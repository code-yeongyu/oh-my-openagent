import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { normalizer } from "./normalize"
import { REPO_ROOT } from "./registry"
import {
  type CliScenario,
  type LoopParseScenario,
  type Scenario,
  SCENARIOS,
  type SdkScenario,
  type ToolScenario,
} from "./scenarios"
import { discoverOmoTools, openToolSession } from "./tool-registry"
import { type DeclaredVersions, maskDeclaredVersions, readDeclaredVersions } from "./version-mask"

// Runs the scenario table against one tree and records each outcome, normalized so that the merge base and the head
// can be compared byte for byte: the sandbox, the tree and the temp directory are replaced by fixed names.

export type Outcome = Readonly<Record<string, unknown>>

const ENTRY: Readonly<Record<CliScenario["surface"], string>> = {
  native: "packages/omo-native/bin/omo.js",
  opencode: "packages/omo-opencode/src/cli/index.ts",
}
const CLI_BUDGET_MS = 30_000

async function runCli(tree: string, scenario: CliScenario): Promise<Outcome> {
  const sandbox = mkdtempSync(join(tmpdir(), "sdk-parity-cli-"))
  const home = join(sandbox, "home")
  const cwd = join(sandbox, "cwd")
  mkdirSync(home)
  mkdirSync(cwd)
  try {
    const child = Bun.spawn([process.execPath, join(tree, ENTRY[scenario.surface]), ...scenario.argv], {
      cwd,
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: home,
        TMPDIR: sandbox,
        TERM: "dumb",
        NO_COLOR: "1",
        OMO_SERVICE_API_URL: "http://127.0.0.1:9",
        OMO_SERVICE_ACCOUNTS_URL: "http://127.0.0.1:9",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: CLI_BUDGET_MS,
      killSignal: "SIGKILL",
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const clean = normalizer([
      [sandbox, "<sandbox>"],
      [tree, "<tree>"],
    ])
    return { exit, stdout: clean(stdout), stderr: clean(stderr) }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

const SDK_ENTRY = "packages/omo-senpi/src/components/omo-sdk/index.ts"

// The child imports the tree's own SDK entry, so the merge base answers with the merge base's code.
const SDK_DRIVER = `
const [entry, member, home, cwd, environment] = process.argv.slice(1)
const sdk = (await import(entry)).createOmoSdk({ env: environment === "process" ? {} : { HOME: home }, cwd })
const call = member.split(".").reduce((node, key) => node[key], sdk)
process.stdout.write(JSON.stringify(await call()))
`

async function runSdk(tree: string, scenario: SdkScenario): Promise<Outcome> {
  const sandbox = mkdtempSync(join(tmpdir(), "sdk-parity-sdk-"))
  const home = join(sandbox, "home")
  const cwd = join(home, "project")
  mkdirSync(cwd, { recursive: true })
  try {
    for (const [path, content] of Object.entries(scenario.files)) {
      mkdirSync(dirname(join(home, path)), { recursive: true })
      writeFileSync(join(home, path), content)
    }
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        SDK_DRIVER,
        join(tree, SDK_ENTRY),
        scenario.member,
        home,
        cwd,
        ...(scenario.environment === undefined ? [] : [scenario.environment]),
      ],
      {
        cwd,
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: sandbox, NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: CLI_BUDGET_MS,
        killSignal: "SIGKILL",
      },
    )
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const clean = normalizer([
      [sandbox, "<sandbox>"],
      [tree, "<tree>"],
    ])
    return exit === 0 ? { answer: JSON.parse(clean(stdout)) } : { exit, stderr: clean(stderr) }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

async function runTools(tree: string, scenarios: readonly ToolScenario[]): Promise<Map<string, Outcome>> {
  const outcomes = new Map<string, Outcome>()
  if (scenarios.length === 0) return outcomes
  const session = await openToolSession(tree)
  const clean = normalizer([
    [tree, "<tree>"],
    [tmpdir(), "<tmp>"],
  ])
  try {
    for (const scenario of scenarios) {
      try {
        outcomes.set(scenario.id, {
          result: JSON.parse(clean(JSON.stringify((await session.execute(scenario.tool, scenario.args)) ?? null))),
        })
      } catch (error) {
        outcomes.set(scenario.id, { threw: clean(error instanceof Error ? error.message : String(error)) })
      }
    }
  } finally {
    await session.close()
  }
  return outcomes
}

const LOOP_PARSER = "packages/omo-codex/plugin/components/ulw-loop/src/cli-arg-parser.ts"

async function runLoopParse(tree: string, scenario: LoopParseScenario): Promise<Outcome> {
  const parser = (await import(join(tree, LOOP_PARSER))) as { positionalText: (argv: readonly string[]) => string }
  return { brief: parser.positionalText(scenario.argv) }
}

export async function runScenarios(
  tree: string,
  scenarios: readonly Scenario[] = SCENARIOS,
): Promise<Record<string, Outcome>> {
  const tools = await runTools(
    tree,
    scenarios.filter((scenario): scenario is ToolScenario => scenario.surface === "tool"),
  )
  const out: Record<string, Outcome> = {}
  for (const scenario of scenarios)
    out[scenario.id] =
      scenario.surface === "tool"
        ? (tools.get(scenario.id) ?? {})
        : scenario.surface === "loop-parse"
          ? await runLoopParse(tree, scenario)
          : scenario.surface === "sdk"
            ? await runSdk(tree, scenario)
            : await runCli(tree, scenario)
  return out
}

// The committed goldens (--out) hold each outcome with the tree's declared versions masked (#15464).
function goldensOf(outcomes: Record<string, Outcome>, versions: DeclaredVersions | undefined): Record<string, Outcome> {
  if (versions === undefined) return outcomes
  return Object.fromEntries(
    Object.entries(outcomes).map(([id, outcome]) => {
      const golden = maskDeclaredVersions(outcome, versions)
      if (golden === undefined)
        throw new Error(`scenario ${id} prints a version placeholder itself; it cannot be masked`)
      return [id, golden]
    }),
  )
}

if (import.meta.main) {
  const at = (flag: string): string | undefined => {
    const index = process.argv.indexOf(flag)
    return index < 0 ? undefined : process.argv[index + 1]
  }
  const tree = at("--tree") ?? REPO_ROOT
  const outcomes = await runScenarios(tree)
  const out = at("--out")
  const side = process.argv.includes("--with-tools")
    ? { outcomes, tools: await discoverOmoTools(tree) }
    : out === undefined
      ? outcomes
      : goldensOf(outcomes, readDeclaredVersions(tree))
  const text = `${JSON.stringify(side, null, 2)}\n`
  if (out === undefined) process.stdout.write(text)
  else writeFileSync(out, text)
  process.exit(0)
}
