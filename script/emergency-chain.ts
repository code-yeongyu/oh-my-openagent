/**
 * The emergency chain senpi -> omo -> desktop (`bun script/emergency.ts`, docs/reference/emergency-chain.md): the
 * release steps in dependency order, each read back before the next starts, each result kept in a state file so a
 * run resumes with `--from <step>`. It uses the dispatch inputs the workflows have when it runs: the emergency
 * inputs of the hotfix route when a workflow declares them, today's (`sha`, `ci_basis_receipt`, `source_sha`)
 * otherwise, and says which. Every wait is bounded and every failure names the command that resumes.
 */
export const STEPS = ["queue", "senpi", "omo-pin", "omo", "desktop-pin", "desktop"] as const
export type Step = (typeof STEPS)[number]
const SENPI = "code-yeongyu/senpi"
const OMO = "code-yeongyu/oh-my-openagent"
const DESKTOP = "sisyphuslabs/omo-desktop-app"
const SCRATCH_WORKFLOW = /^(scratch|diag|tmp)[-_]/

export type Run = (
  command: readonly string[],
  cwd?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>
export type ChainDeps = {
  readonly run: Run
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  readonly log: (line: string) => void
  readonly tempDir: () => Promise<string>
}

export type ChainOptions = {
  readonly incident: string
  readonly reason: string
  readonly senpiSha: string | null
  readonly senpiReceipt: string | null
  readonly senpiPrs: string | null
  readonly desktopVersion: string | null
  readonly from: Step
  readonly dryRun: boolean
  readonly waitMinutes: number
}

export type State = Partial<Record<Step, Readonly<Record<string, unknown>>>>
export class ChainStopped extends Error {}
const stop = (reason: string): never => {
  throw new ChainStopped(reason)
}

async function must(deps: ChainDeps, what: string, command: readonly string[], cwd?: string): Promise<string> {
  const result = await deps.run(command, cwd)
  if (result.code !== 0) stop(`${what} failed: ${(result.stderr || result.stdout).trim().slice(-400)}`)
  return result.stdout.trim()
}

export function dispatchInputs(yaml: string): ReadonlySet<string> {
  const block = /workflow_dispatch:\n\s+inputs:\n([\s\S]*?)\n(?:\S|  [a-z_]+:\s*$)/m.exec(yaml)?.[1] ?? ""
  return new Set([...block.matchAll(/^ {6}([A-Za-z0-9_-]+):\s*$/gm)].map((match) => match[1] ?? ""))
}

async function workflowInputs(deps: ChainDeps, repo: string, file: string, ref: string): Promise<ReadonlySet<string>> {
  const encoded = await must(deps, `reading ${repo} ${file}`, [
    "gh",
    "api",
    `repos/${repo}/contents/.github/workflows/${file}?ref=${ref}`,
    "--jq",
    ".content",
  ])
  return dispatchInputs(Buffer.from(encoded, "base64").toString("utf8"))
}

async function versions(deps: ChainDeps, pkg: string): Promise<readonly string[]> {
  const cwd = await deps.tempDir()
  const out = await must(deps, `npm view ${pkg}`, ["npm", "view", pkg, "versions", "--json"], cwd)
  const parsed: unknown = JSON.parse(out)
  return Array.isArray(parsed) ? parsed.map(String) : []
}

async function waitFor<T>(deps: ChainDeps, what: string, minutes: number, probe: () => Promise<T | null>): Promise<T> {
  const deadline = deps.now() + minutes * 60_000
  for (;;) {
    const found = await probe()
    if (found !== null) return found
    if (deps.now() >= deadline) return stop(`${what} did not happen within ${minutes} min`)
    await deps.sleep(30_000)
  }
}

async function newVersion(deps: ChainDeps, pkg: string, before: readonly string[], minutes: number): Promise<string> {
  return waitFor(
    deps,
    `a new ${pkg} version on the registry`,
    minutes,
    async () => (await versions(deps, pkg)).find((v) => !before.includes(v)) ?? null,
  )
}

async function tagCommit(deps: ChainDeps, repo: string, tag: string): Promise<string> {
  const listed = await must(deps, `reading ${repo} ${tag}`, [
    "git",
    "ls-remote",
    "--tags",
    `https://github.com/${repo}.git`,
    `refs/tags/${tag}`,
    `refs/tags/${tag}^{}`,
  ])
  const lines = listed.split("\n").filter(Boolean)
  const peeled = lines.find((line) => line.endsWith("^{}")) ?? lines[0]
  return peeled?.split("\t")[0] ?? stop(`${repo} has no tag ${tag}`)
}

async function lastJson(
  deps: ChainDeps,
  what: string,
  command: readonly string[],
  cwd: string,
): Promise<Readonly<Record<string, unknown>>> {
  const out = await must(deps, what, command, cwd)
  const line = out.split("\n").filter(Boolean).at(-1) ?? ""
  const parsed: unknown = (() => {
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  })()
  return typeof parsed === "object" && parsed !== null
    ? Object.fromEntries(Object.entries(parsed))
    : stop(`${what} printed no JSON line`)
}

const need = (options: ChainOptions, value: unknown, what: string): string =>
  typeof value === "string" && value !== ""
    ? value
    : options.dryRun
      ? `<${what}>`
      : stop(`no ${what} in the state; run the step that produces it first`)

async function comment(deps: ChainDeps, options: ChainOptions, text: string): Promise<void> {
  if (!options.dryRun)
    await deps.run(["gh", "issue", "comment", options.incident, "--body", `Emergency chain: ${text}`])
}

async function clearQueue(deps: ChainDeps, options: ChainOptions) {
  const cancelled: string[] = []
  for (const repo of [SENPI, OMO]) {
    const out = await must(deps, `listing ${repo} queued runs`, [
      "gh",
      "run",
      "list",
      "-R",
      repo,
      "--status",
      "queued",
      "--limit",
      "100",
      "--json",
      "databaseId,workflowName,url",
    ])
    const runs: unknown = JSON.parse(out || "[]")
    for (const run of Array.isArray(runs) ? runs : []) {
      const name = String(Reflect.get(Object(run), "workflowName") ?? "")
      if (!SCRATCH_WORKFLOW.test(name)) continue
      cancelled.push(`${repo} ${name} ${String(Reflect.get(Object(run), "url"))}`)
      if (!options.dryRun)
        await deps.run(["gh", "run", "cancel", String(Reflect.get(Object(run), "databaseId")), "-R", repo])
    }
  }
  return { cancelled }
}

async function senpiStep(deps: ChainDeps, options: ChainOptions) {
  const sha = options.senpiSha ?? stop("--senpi-sha is required for the senpi step (or start --from omo-pin)")
  const status = await must(deps, "checking the senpi commit", [
    "gh",
    "api",
    `repos/${SENPI}/compare/${sha}...main`,
    "--jq",
    ".status",
  ])
  if (status !== "identical" && status !== "ahead") stop(`${sha} is not on senpi's main`)
  const inputs = await workflowInputs(deps, SENPI, "publish-npm.yml", "main")
  const route = inputs.has("hotfix_base") && options.senpiPrs !== null ? "hotfix" : "pinned-sha"
  const latest =
    route === "hotfix"
      ? await must(
          deps,
          "reading senpi latest",
          ["npm", "view", "@code-yeongyu/senpi", "dist-tags.latest"],
          await deps.tempDir(),
        )
      : ""
  const fields =
    route === "hotfix"
      ? [
          "-f",
          `hotfix_base=v${latest}`,
          "-f",
          `hotfix_prs=${options.senpiPrs ?? ""}`,
          "-f",
          `hotfix_reason=${options.reason}`,
          "-F",
          "hold_latest=true",
        ]
      : options.senpiReceipt !== null
        ? ["-f", `sha=${sha}`, "-f", `ci_basis_receipt=${options.senpiReceipt}`, "-f", `ci_basis_head=${sha}`]
        : ["-f", `sha=${sha}`, "-F", "force_tests=true"]
  deps.log(`senpi: ${route} route, gh workflow run publish-npm.yml -R ${SENPI} --ref main ${fields.join(" ")}`)
  if (options.dryRun) return { route, dispatch: fields }
  const before = await versions(deps, "@code-yeongyu/senpi")
  await must(deps, "dispatching senpi", [
    "gh",
    "workflow",
    "run",
    "publish-npm.yml",
    "-R",
    SENPI,
    "--ref",
    "main",
    ...fields,
  ])
  const version = await newVersion(deps, "@code-yeongyu/senpi", before, options.waitMinutes)
  const commit = await tagCommit(deps, SENPI, `v${version}`)
  await comment(deps, options, `senpi ${version} is on the registry (release commit ${commit}).`)
  return { route, version, commit }
}

async function omoPinStep(deps: ChainDeps, options: ChainOptions, state: State) {
  const version = need(options, state.senpi?.["version"], "senpi version")
  const inputs = await workflowInputs(deps, OMO, "publish.yml", "dev")
  if (inputs.has("emergency_pin_senpi")) return { route: "emergency-input", version }
  deps.log(
    `omo-pin: waiting for dev to pin @code-yeongyu/senpi ${version} (open and merge the pin pull request; EQ.omo: write the runtime-build.json line the freshness test prints)`,
  )
  if (options.dryRun) return { route: "pin-pr", version }
  const sha = await waitFor(deps, `dev pinning senpi ${version}`, options.waitMinutes * 2, async () => {
    const encoded = await must(deps, "reading dev package.json", [
      "gh",
      "api",
      `repos/${OMO}/contents/package.json?ref=dev`,
      "--jq",
      ".content",
    ])
    const pkg: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
    const pinned = Reflect.get(Object(Reflect.get(Object(pkg), "devDependencies")), "@code-yeongyu/senpi")
    return pinned === version
      ? must(deps, "reading dev", ["gh", "api", `repos/${OMO}/commits/dev`, "--jq", ".sha"])
      : null
  })
  await comment(deps, options, `omo dev pins senpi ${version} at ${sha}.`)
  return { route: "pin-pr", version, source: sha }
}

async function omoStep(deps: ChainDeps, options: ChainOptions, state: State) {
  const pin = state["omo-pin"] ?? {}
  const inputs = await workflowInputs(deps, OMO, "publish.yml", "dev")
  const fields =
    pin["route"] === "emergency-input" && inputs.has("emergency_pin_senpi")
      ? [
          "-f",
          `emergency_pin_senpi=${need(options, pin["version"], "senpi version")}`,
          "-f",
          `emergency_reason=${options.reason}`,
        ]
      : ["-f", "bump=patch", "-f", `source_sha=${need(options, pin["source"], "pinned dev commit")}`]
  deps.log(`omo: gh workflow run publish.yml -R ${OMO} --ref dev ${fields.join(" ")}`)
  if (options.dryRun) return { dispatch: fields }
  const before = await versions(deps, "omo-ai")
  await must(deps, "dispatching omo", ["gh", "workflow", "run", "publish.yml", "-R", OMO, "--ref", "dev", ...fields])
  const version = await newVersion(deps, "omo-ai", before, options.waitMinutes * 3)
  const commit = await tagCommit(deps, OMO, `v${version}`)
  await comment(deps, options, `omo-ai ${version} is on the registry (tag v${version} at ${commit}).`)
  return { version, tag: `v${version}`, commit }
}

async function desktopClone(deps: ChainDeps): Promise<string> {
  const dir = `${await deps.tempDir()}/omo-desktop-app`
  await must(deps, "cloning the desktop app", ["git", "clone", "-q", `https://github.com/${DESKTOP}.git`, dir])
  await must(deps, "installing the desktop app", ["vp", "i"], dir)
  return dir
}

async function desktopPinStep(deps: ChainDeps, options: ChainOptions, state: State) {
  const senpi = need(options, state.senpi?.["commit"], "senpi release commit")
  const omo = need(options, state.omo?.["tag"], "omo tag")
  const command = [
    "node",
    "scripts/emergency-release.ts",
    "pin",
    "--senpi",
    senpi,
    "--omo",
    omo,
    "--reason",
    options.reason,
    "--incident",
    options.incident,
    ...(options.dryRun ? ["--dry-run"] : []),
  ]
  deps.log(`desktop-pin: ${command.join(" ")}`)
  if (options.dryRun) return { command }
  return lastJson(deps, "the desktop pin", command, await desktopClone(deps))
}

async function desktopStep(deps: ChainDeps, options: ChainOptions, state: State) {
  const version = options.desktopVersion ?? stop("--desktop-version is required for the desktop step")
  const pr = need(options, state["desktop-pin"]?.["pr"], "desktop pin pull request")
  deps.log(`desktop: wait for ${pr} to merge, then release ${version} from its merge commit`)
  if (options.dryRun) return { pr, version }
  const merge = await waitFor(deps, `${pr} to merge`, options.waitMinutes * 2, async () => {
    const view: unknown = JSON.parse(
      await must(deps, "reading the pin pull request", ["gh", "pr", "view", pr, "--json", "state,mergeCommit"]),
    )
    return Reflect.get(Object(view), "state") === "MERGED"
      ? String(Reflect.get(Object(Reflect.get(Object(view), "mergeCommit")), "oid"))
      : null
  })
  const command = [
    "node",
    "scripts/emergency-release.ts",
    "release",
    "--version",
    version,
    "--sha",
    merge,
    "--reason",
    options.reason,
    "--incident",
    options.incident,
    "--wait",
  ]
  return lastJson(deps, "the desktop release", command, await desktopClone(deps))
}

export async function runChain(
  deps: ChainDeps,
  options: ChainOptions,
  state: State,
  save: (state: State) => Promise<void>,
): Promise<State> {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(options.incident))
    stop("--incident must be a GitHub issue URL")
  if (options.reason.trim() === "") stop("--reason is required")
  if (options.senpiSha !== null && !/^[0-9a-f]{40}$/.test(options.senpiSha)) stop("--senpi-sha must be a 40-hex commit")
  if (options.desktopVersion !== null && !/^\d+\.\d+\.\d+$/.test(options.desktopVersion))
    stop("--desktop-version must be X.Y.Z")
  const run: Record<Step, () => Promise<Readonly<Record<string, unknown>>>> = {
    queue: () => clearQueue(deps, options),
    senpi: () => senpiStep(deps, options),
    "omo-pin": () => omoPinStep(deps, options, state),
    omo: () => omoStep(deps, options, state),
    "desktop-pin": () => desktopPinStep(deps, options, state),
    desktop: () => desktopStep(deps, options, state),
  }
  let current: State = state
  for (const step of STEPS.slice(STEPS.indexOf(options.from))) {
    try {
      const result = await run[step]()
      current = { ...current, [step]: result }
      state = current
      if (!options.dryRun) await save(current)
    } catch (error) {
      if (error instanceof ChainStopped) {
        throw new ChainStopped(`${step}: ${error.message}; after fixing it, resume with --from ${step}`)
      }
      throw error
    }
  }
  return current
}
