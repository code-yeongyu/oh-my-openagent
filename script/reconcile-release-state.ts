import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { generateLanding, git, inspectStamp, resolve, verifyLanding } from "./release-state-generation.ts"
import { type Candidate, type OpenLanding, type Plan, planLandings } from "./release-state-plan.ts"
import { armAutoMerge, DEFAULT_HEAD_SYNC_DELAYS_MS } from "./release-state-pr-head-sync.ts"

export type WriteOptions = {
  readonly repo?: string
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly sleep?: (ms: number) => Promise<void>
  readonly headSyncDelaysMs?: readonly number[]
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function outputFlag(name: "stale" | "work", env: NodeJS.ProcessEnv = process.env) {
  const path = env.GITHUB_OUTPUT
  if (!path) throw new Error("missing GITHUB_OUTPUT")
  appendFileSync(path, `${name}=true\n`)
}

function readPlan(dir: string) {
  const lines = (file: string) => readFileSync(join(dir, file), "utf8").trim().split("\n").filter(Boolean)
  const open: OpenLanding[] = lines("open").map((line) => JSON.parse(line))
  return planLandings(new Set(lines("published")), open)
}

function generate(dir: string, output: string) {
  const plan = readPlan(dir)
  const { selected, base } = plan
  if (!selected && !plan.close.length) return console.log(`No outstanding release state on ${base}.`)
  if (selected) {
    const { tag, stamp } = selected
    const landing = generateLanding(inspectStamp(base, stamp, tag))
    // Send only the new commit and its objects. The writer has both parents in its own clean checkout.
    git("update-ref", "refs/heads/generated-landing", landing)
    git("bundle", "create", join(output, "landing.bundle"), "refs/heads/generated-landing", `^${base}`, `^${stamp}`)
    console.log(`Generated ${tag} landing ${landing} on ${base}.`)
  }
  writeFileSync(join(output, "plan.json"), JSON.stringify(plan))
  outputFlag("work")
}

// The unprivileged writer preflight recomputes the plan from a new checkout and a new GitHub inventory, not
// instructions from the artifact. No install or package build runs in the writer job.
function verify(dir: string, output: string) {
  const plan = readPlan(dir)
  if (JSON.stringify(plan) !== readFileSync(join(output, "plan.json"), "utf8")) return stale()
  const { base, selected } = plan
  let landing: string | undefined
  if (selected) {
    git("fetch", "--quiet", "--no-tags", join(output, "landing.bundle"), "refs/heads/generated-landing")
    landing = resolve("FETCH_HEAD")
    const { tag, stamp, head } = selected
    const input = inspectStamp(base, stamp, tag)
    verifyLanding(input, landing)
    if (head && (input.proof.remaining.length || resolve(`${head}^1`) === base)) {
      // A docs-only dev push need not churn an open landing if Git merges it to exactly the regenerated tree.
      try {
        if (
          git("merge-tree", "--write-tree", "--no-messages", base, head).trim() ===
          git("rev-parse", `${landing}^{tree}`).trim()
        )
          landing = head
      } catch (error) {
        if (!(error instanceof Error && "status" in error && error.status === 1)) throw error
      }
    }
  }
  writeFileSync(join(dir, "verified.json"), JSON.stringify({ plan, landing }))
}

function stale(env: NodeJS.ProcessEnv = process.env) {
  console.log("Release-state lease moved. Recompute on the latest dev before writing.")
  outputFlag("stale", env)
}

function matchesLease(plan: Plan, item: Candidate, expected = item.head, runGit: (...args: string[]) => string = git) {
  const ref = `refs/heads/${item.branch}`
  const tag = `refs/tags/${item.tag}`
  const rows = runGit("ls-remote", "origin", "refs/heads/dev", "refs/heads/master", ref, tag, `${tag}^{}`)
    .trim()
    .split("\n")
  const refs = new Map(
    rows.map((row) => {
      const [id, name] = row.split("\t")
      return [name, id]
    }),
  )
  return (
    refs.get("refs/heads/dev") === plan.base &&
    refs.get("refs/heads/master") === plan.mirror &&
    (refs.get(`${tag}^{}`) ?? refs.get(tag)) === item.stamp &&
    (refs.get(ref) ?? "") === expected
  )
}

export async function write(dir: string, options: WriteOptions = {}): Promise<void> {
  const { plan, landing }: { plan: Plan; landing?: string } = JSON.parse(
    readFileSync(join(dir, "verified.json"), "utf8"),
  )
  const env = options.env ?? process.env
  const repo = options.repo ?? env.GITHUB_REPOSITORY
  if (!repo) throw new Error("missing GITHUB_REPOSITORY")
  const runGit = (...args: string[]) =>
    execFileSync("git", args, { cwd: options.cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const gh = (...args: string[]) =>
    execFileSync("gh", ["pr", ...args, "--repo", repo], { cwd: options.cwd, env, encoding: "utf8" }).trim()
  const onStale = () => stale(env)
  const checkLease = (candidate: Candidate, expected = candidate.head) =>
    matchesLease(plan, candidate, expected, runGit)
  for (const item of [...plan.pause, ...plan.close]) {
    if (!checkLease(item)) return onStale()
    if (item.armed) gh("merge", String(item.number), "--disable-auto")
    if ("reason" in item && typeof item.reason === "string") {
      if (!checkLease(item)) return onStale()
      gh("close", String(item.number), "--comment", item.reason)
    }
  }
  const item = plan.selected
  if (!item || !landing) return
  if (!checkLease(item)) return onStale()
  const { branch, head, tag } = item
  if (landing !== head) {
    if (item.armed) {
      gh("merge", String(item.number), "--disable-auto")
      if (!checkLease(item)) return onStale()
    }
    const ref = `refs/heads/${branch}`
    try {
      runGit("push", `--force-with-lease=${ref}:${head}`, "origin", `${landing}:${ref}`)
    } catch (error) {
      if (!checkLease(item)) return onStale()
      throw error
    }
  }
  if (!checkLease(item, landing)) return onStale()
  const number =
    item.number ??
    Number(
      gh(
        "create",
        "--base",
        "dev",
        "--head",
        branch,
        "--title",
        `release: ${tag}`,
        "--body",
        `Automated release-state PR for ${tag}. ${tag} is already published. This lands its verified release state on dev.`,
      )
        .split("/")
        .at(-1),
    )
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`missing PR number for ${branch}`)
  if (!item.armed || head !== landing) {
    const armed = await armAutoMerge({
      prNumber: number,
      landing,
      gh,
      matchesLease: () => checkLease(item, landing),
      onStale,
      sleep: options.sleep ?? defaultSleep,
      delaysMs: options.headSyncDelaysMs ?? DEFAULT_HEAD_SYNC_DELAYS_MS,
    })
    if (!armed) return
  }
  console.log(`Release-state PR #${number}: ${tag} on ${plan.base} at ${landing}.`)
}

if (import.meta.main) {
  const [operation, dir, output] = process.argv.slice(2)
  if (operation === "generate") generate(dir, output)
  else if (operation === "verify") verify(dir, output)
  else if (operation === "write") await write(dir)
  else throw new Error("expected generate, verify or write")
}
