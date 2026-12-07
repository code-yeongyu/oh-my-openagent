#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { isRegenerableDevArtifact } from "./regenerable-dev-artifacts.mjs"
import { isGeneratedReleasePath, isReleaseStatePath, legacyReleaseArtifactPaths } from "./release-state-paths.mjs"

// The emergency route of publish.yml (#15779): publish the last release tag plus merged fix PRs without certifying dev's
// tip. `admit` (gate-reuse, parent and tagged child) resolves the base and the picks and refuses anything main-line
// releases would not ship; `build` (prepare-release-state) makes the source the stamp runs on: base tag, picks, and the
// release tooling of the dispatch commit; `check-delta` (the tagged child's gate) proves the published tree is exactly
// that plus a release stamp. Each command takes its git, gh and registry access as arguments, so tests drive it.

const MAX_PRS = 20
const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const FULL_SHA = /^[0-9a-f]{40}$/
const TOOLING_PATHS = [
  /^\.github\/workflows\/(?:publish|publish-platform|installer-mirror)\.yml$/,
  /^\.github\/scripts\//,
  /^script\/release-[^/]+$/,
  /^script\/regenerable-dev-artifacts\.mjs$/,
]
// Lockfiles a cherry-pick may conflict in; the stamp procedure regenerates them, like every generated release path.
const REGENERATED_ON_STAMP = [/^bun\.lock$/, /^packages\/omo-codex\/plugin\/package-lock\.json$/]

/** Release tooling the hotfix takes from the dispatch commit: the publish workflows and every release script, no tests. */
const isToolingPath = (path) => TOOLING_PATHS.some((re) => re.test(path)) && !/\.test\.[cm]?[jt]s$/.test(path)
const isRegeneratedArtifact = (path) => isGeneratedReleasePath(path) || isRegenerableDevArtifact(path)
const isRegeneratedOnStamp = (path) => isRegeneratedArtifact(path) || REGENERATED_ON_STAMP.some((re) => re.test(path))

/** `"15700, #15701 15700"` -> `[15700, 15701]`; throws on anything that is not a list of PR numbers. */
export function parsePrs(text) {
  const tokens = String(text ?? "")
    .split(/[\s,]+/)
    .map((token) => token.replace(/^#/, ""))
    .filter(Boolean)
  if (tokens.length === 0)
    throw new Error("emergency_prs is empty: name the merged pull requests to ship, e.g. 15700 or 15700,15701")
  const bad = tokens.filter((token) => !/^[1-9]\d*$/.test(token))
  if (bad.length > 0)
    throw new Error(
      `emergency_prs must be pull request numbers separated by commas or spaces; not a number: ${bad.join(", ")}`,
    )
  const numbers = [...new Set(tokens.map(Number))]
  if (numbers.length > MAX_PRS)
    throw new Error(
      `emergency_prs names ${numbers.length} pull requests; an emergency release ships at most ${MAX_PRS}`,
    )
  return numbers
}

const formatPicks = (picks) => picks.map(({ number, sha }) => `${number}=${sha}`).join(",")
function parsePicks(text) {
  const picks = String(text ?? "")
    .split(",")
    .filter(Boolean)
    .map((entry) => {
      const match = /^([1-9]\d*)=([0-9a-f]{40})$/.exec(entry)
      if (!match) throw new Error(`pick ${JSON.stringify(entry)} is not <pr>=<40-hex sha>`)
      return { number: Number(match[1]), sha: match[2] }
    })
  if (picks.length === 0) throw new Error("no picks")
  return picks
}

/**
 * All refusals at once. The base defaults to the npm latest omo-ai version; each PR must be merged into dev with its
 * merge commit on origin/dev. Picks come back in merge order.
 * @param {{base: string, prs: string, latestPublished: () => Promise<string|null>, published: (version: string) => Promise<boolean>,
 *   tagCommit: (tag: string) => string|null, pullRequest: (n: number) => {merged: boolean, state: string, base: string, mergeSha: string|null, mergedAt: string|null},
 *   onDev: (sha: string) => boolean}} deps
 */
export async function admitEmergency(deps) {
  const refusals = []
  let base = (deps.base ?? "").trim()
  let baseSha = ""
  try {
    if (base === "") {
      const latest = await deps.latestPublished()
      if (!latest)
        throw new Error("could not read the npm latest version of omo-ai; pass emergency_base_tag explicitly")
      base = `v${latest}`
    }
    if (!TAG_RE.test(base))
      throw new Error(`emergency_base_tag ${JSON.stringify(base)} is not a release tag like v5.1.89`)
    if (!(await deps.published(base.slice(1))))
      throw new Error(
        `emergency_base_tag ${base} is not published on npm; an emergency release starts from a release users already run`,
      )
    baseSha = deps.tagCommit(base) ?? ""
    if (!FULL_SHA.test(baseSha)) throw new Error(`tag ${base} does not exist`)
  } catch (error) {
    refusals.push(error.message)
  }
  let numbers = []
  try {
    numbers = parsePrs(deps.prs)
  } catch (error) {
    refusals.push(error.message)
  }
  const picks = []
  for (const number of numbers) {
    const pr = deps.pullRequest(number)
    if (!pr.merged)
      refusals.push(
        `#${number} is ${pr.state}, not merged; an emergency release ships only pull requests dev already has`,
      )
    else if (pr.base !== "dev") refusals.push(`#${number} was merged into ${pr.base}, not dev`)
    else if (!FULL_SHA.test(pr.mergeSha ?? "") || !deps.onDev(pr.mergeSha))
      refusals.push(`#${number}'s merge commit ${String(pr.mergeSha).slice(0, 12)} is not on origin/dev`)
    else picks.push({ number, sha: pr.mergeSha, mergedAt: pr.mergedAt ?? "" })
  }
  picks.sort((left, right) => left.mergedAt.localeCompare(right.mergedAt))
  return { base, baseSha, picks: picks.map(({ number, sha }) => ({ number, sha })), refusals }
}

/**
 * Check out `branch` at the base tag, cherry-pick each merge commit (`-m 1` for a merge) in merge order, then commit the
 * dispatch commit's release tooling. The stamp alone writes the files it rebuilds (generated release paths): a pick's
 * edits to them, conflicted or not, go back to the base's bytes and the stamp rebuilds them from the picked sources.
 * Taking a pick's generated bytes (built on dev) and rebuilding them on the base rewrote whole bundles in the scanned
 * delta, and the secret scan read the base's own unchanged code as new lines (#16211). A lockfile is only text-stamped,
 * never re-resolved, so it keeps the pick's dependency edits and a conflict in it takes the pick's side. Any other
 * conflict aborts and names the fallback. Returns the source commit.
 */
export function buildEmergencySource({ baseSha, picks, dispatchSha, branch, git, log }) {
  git(["checkout", "-q", "-B", branch, baseSha])
  for (const { number, sha } of picks) {
    const merge = git(["rev-list", "--parents", "-n", "1", sha]).trim().split(/\s+/).length > 2
    const before = git(["rev-parse", "HEAD"]).trim()
    // Puts each regenerated path back to its bytes before the pick, or removes it when the base has none.
    const toBase = (paths) => {
      const onBase = new Set(
        git(["ls-tree", "-r", "--name-only", before, "--", ...paths])
          .split("\n")
          .filter(Boolean),
      )
      const kept = paths.filter((path) => onBase.has(path))
      const added = paths.filter((path) => !onBase.has(path))
      if (kept.length > 0) git(["checkout", before, "--", ...kept])
      if (added.length > 0) git(["rm", "-q", "--force", "--ignore-unmatch", "--", ...added])
    }
    try {
      git(["cherry-pick", "-x", ...(merge ? ["-m", "1"] : []), sha])
    } catch {
      const unmerged = git(["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean)
      if (unmerged.length === 0 || !unmerged.every(isRegeneratedOnStamp)) {
        git(["cherry-pick", "--abort"])
        throw new Error(
          `#${number} (${sha.slice(0, 12)}) does not apply to the base${unmerged.length ? ` (conflicts: ${unmerged.join(", ")})` : ""}. Add the merged PRs it builds on to emergency_prs, or cut a normal release (source_sha for a green dev commit)`,
        )
      }
      const rebuilt = unmerged.filter(isRegeneratedArtifact)
      const locks = unmerged.filter((path) => REGENERATED_ON_STAMP.some((re) => re.test(path)))
      if (rebuilt.length > 0) toBase(rebuilt)
      if (locks.length > 0) {
        git(["checkout", "--theirs", "--", ...locks])
        git(["add", "--", ...locks])
      }
      git(["-c", "core.editor=true", "cherry-pick", "--continue", "--allow-empty"])
    }
    const rebuilt = git(["diff", "--no-renames", "--name-only", before, "HEAD"])
      .split("\n")
      .filter((path) => path !== "" && isRegeneratedArtifact(path))
    if (rebuilt.length > 0) {
      toBase(rebuilt)
      git(["-c", "core.editor=true", "commit", "-q", "--amend", "--no-edit", "--allow-empty"])
      log(`  #${number}: generated files keep the base's bytes and are rebuilt by the stamp: ${rebuilt.join(", ")}`)
    }
    log(`  picked #${number} (${sha.slice(0, 12)})`)
  }
  const tooling = git(["ls-tree", "-r", "--name-only", dispatchSha]).split("\n").filter(isToolingPath)
  const stale = git(["ls-tree", "-r", "--name-only", "HEAD"])
    .split("\n")
    .filter((path) => isToolingPath(path) && !tooling.includes(path))
  git(["checkout", dispatchSha, "--", ...tooling])
  if (stale.length > 0) git(["rm", "-q", "--", ...stale])
  if (git(["diff", "--cached", "--name-only"]).trim() !== "")
    git(["commit", "-q", "-m", `emergency: release tooling from ${dispatchSha.slice(0, 12)}`])
  return git(["rev-parse", "HEAD"]).trim()
}

/**
 * Paths of base..head that are not a pick's own change, release tooling or a release stamp path.
 * @param {{ changed: readonly string[], pickPaths: readonly string[], legacyArtifacts?: readonly string[] }} input
 */
export function deltaRefusals({ changed, pickPaths, legacyArtifacts = [] }) {
  const allowed = new Set(pickPaths)
  const legacy = new Set(legacyArtifacts)
  const outside = changed.filter(
    (path) =>
      !allowed.has(path) &&
      !isToolingPath(path) &&
      !isReleaseStatePath(path) &&
      !legacy.has(path),
  )
  return outside.length === 0
    ? []
    : [
        `the emergency source changes files that no picked PR, release tooling or release stamp explains: ${outside.join(", ")}`,
      ]
}

function cli() {
  const [command] = process.argv.slice(2)
  const env = process.env
  const git = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8" })
  const output = (lines) => env.GITHUB_OUTPUT && appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`)
  const log = (line) => process.stdout.write(`${line}\n`)
  const fail = (refusals) => {
    for (const refusal of refusals) process.stdout.write(`::error::${refusal}\n`)
    process.exit(1)
  }
  if (command === "admit") {
    const registry = async (path) => fetch(`https://registry.npmjs.org/${path}`)
    return admitEmergency({
      base: env.EMERGENCY_BASE_TAG,
      prs: env.EMERGENCY_PRS,
      latestPublished: async () => (await (await registry("omo-ai/latest")).json()).version ?? null,
      published: async (version) => (await registry(`oh-my-opencode/${version}`)).status === 200,
      tagCommit: (tag) => {
        try {
          return git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]).trim()
        } catch {
          return null
        }
      },
      pullRequest: (number) => {
        const pr = JSON.parse(gh(["api", `repos/${env.REPOSITORY}/pulls/${number}`]))
        return {
          merged: pr.merged === true,
          state: pr.state,
          base: pr.base.ref,
          mergeSha: pr.merge_commit_sha,
          mergedAt: pr.merged_at,
        }
      },
      onDev: (sha) => {
        try {
          git(["merge-base", "--is-ancestor", sha, "origin/dev"])
          return true
        } catch {
          return false
        }
      },
    }).then((result) => {
      if (result.refusals.length > 0) fail(result.refusals)
      output([`base_tag=${result.base}`, `base_sha=${result.baseSha}`, `picks=${formatPicks(result.picks)}`])
      log(
        `Emergency release admitted: ${result.base} plus ${result.picks.map(({ number }) => `#${number}`).join(", ")}`,
      )
    })
  }
  if (command === "build") {
    const source = buildEmergencySource({
      baseSha: env.BASE_SHA,
      picks: parsePicks(env.PICKS),
      dispatchSha: env.GITHUB_SHA,
      branch: env.BRANCH,
      git,
      log,
    })
    output([`source_sha=${source}`])
    return log(`Emergency source ${source} on ${env.BRANCH}`)
  }
  if (command === "check-delta") {
    const picks = parsePicks(env.PICKS)
    try {
      git(["merge-base", "--is-ancestor", env.BASE_SHA, env.HEAD_SHA])
    } catch {
      fail([`the prepared source ${env.HEAD_SHA} does not descend from the base ${env.BASE_SHA}`])
    }
    const names = (from, to) => git(["diff", "--no-renames", "--name-only", from, to]).split("\n").filter(Boolean)
    const pickPaths = picks.flatMap(({ sha }) => names(`${sha}^1`, sha))
    const refusals = deltaRefusals({
      changed: names(env.BASE_SHA, env.HEAD_SHA),
      pickPaths,
      legacyArtifacts: [...legacyReleaseArtifactPaths(env.BASE_SHA)],
    })
    if (refusals.length > 0) fail(refusals)
    return log(
      `${env.BASE_SHA.slice(0, 12)}..${env.HEAD_SHA.slice(0, 12)} is the picks, release tooling and a release stamp.`,
    )
  }
  fail(["usage: release-emergency.mjs admit | build | check-delta (inputs through env)"])
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve(cli()).catch((error) => {
    process.stdout.write(`::error::${error.message}\n`)
    process.exit(1)
  })
}
