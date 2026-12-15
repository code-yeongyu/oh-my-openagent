#!/usr/bin/env bun
// Regenerates every committed generated artifact and golden from its producer (script/ci-platform-bundles.mjs) and
// fails when any tracked output then differs from what is committed. The CI job `generated-artifacts` runs it on
// every pull request and dev push (N-Whys issue: stale generated artifacts and goldens on dev).
import { execFileSync, spawnSync } from "node:child_process"
import { GENERATED_PRODUCERS } from "./ci-platform-bundles.mjs"

export interface Producer {
  readonly name: string
  readonly outputs: readonly RegExp[]
  readonly regenerate?: readonly string[]
  readonly unreproducible?: string
  readonly releaseTrainOnly?: boolean
}

export type Scope = "pr" | "push"

export interface StaleOutput {
  readonly path: string
  readonly producer: string
  readonly command: string
}

export interface RegenerateResult {
  readonly stale: readonly StaleOutput[]
  readonly failed: readonly { readonly producer: string; readonly command: string; readonly status: number | null }[]
}

function changedPaths(root: string): string[] {
  const output = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  })
  return output
    .split("\n")
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).replace(/^.* -> /, ""))
}

export function regenerateGenerated(options: {
  readonly root: string
  readonly producers: readonly Producer[]
  readonly scope?: Scope
}): RegenerateResult {
  const producers = options.producers.filter((producer) => options.scope !== "pr" || producer.releaseTrainOnly !== true)
  const failed: RegenerateResult["failed"][number][] = []
  for (const producer of producers) {
    if (producer.regenerate === undefined) continue
    const [command, ...args] = producer.regenerate
    if (command === undefined) continue
    const run = spawnSync(command, args, { cwd: options.root, stdio: "inherit" })
    if (run.status !== 0)
      failed.push({ producer: producer.name, command: producer.regenerate.join(" "), status: run.status })
  }
  const stale: StaleOutput[] = []
  for (const path of changedPaths(options.root)) {
    const producer = producers.find(({ outputs }) => outputs.some((output) => output.test(path)))
    if (producer?.regenerate === undefined) continue
    stale.push({ path, producer: producer.name, command: producer.regenerate.join(" ") })
  }
  return { stale, failed }
}

function main(): number {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  if (process.argv.includes("--list")) {
    for (const producer of GENERATED_PRODUCERS) {
      console.log(
        `${producer.name}: ${producer.regenerate?.join(" ") ?? `not reproducible (${producer.unreproducible})`}`,
      )
    }
    return 0
  }
  const scope: Scope = process.argv.includes("--scope=pr") ? "pr" : "push"
  const result = regenerateGenerated({ root, producers: GENERATED_PRODUCERS, scope })
  for (const failure of result.failed) {
    console.error(`::error::producer failed (exit ${failure.status}): ${failure.command}`)
  }
  for (const output of result.stale) {
    console.error(`::error file=${output.path}::stale generated artifact; regenerate with: ${output.command}`)
  }
  if (result.failed.length === 0 && result.stale.length === 0) {
    console.log("generated-artifacts: every generated artifact and golden matches its producer")
    return 0
  }
  return 1
}

if (import.meta.main) process.exit(main())
