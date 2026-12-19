#!/usr/bin/env bun
// QA driver for OMO_HOME (#17049): runs a compiled omo with a scratch HOME whose `~/.omo` is a sentinel and a separate
// omo home, traces every file access with strace (Linux), and fails if any access reaches the sentinel `~/.omo`.
// Usage: bun script/qa/omo-home-isolation.ts --omo <compiled omo> [--evidence <dir>]
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { fakeProviderSource } from "./omo-home-isolation-provider"

type Run = {
  readonly name: string
  readonly exitCode: number
  readonly output: string
  readonly touched: readonly string[]
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function treeDigest(root: string): string {
  const hash = createHash("sha256")
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stats = statSync(path)
      hash.update(`${relative(root, path)}\0${stats.mode}\0`)
      if (stats.isDirectory()) walk(path)
      else hash.update(readFileSync(path))
    }
  }
  walk(root)
  return hash.digest("hex")
}

function seedSentinel(home: string): void {
  const omo = join(home, ".omo")
  for (const directory of ["account-state", "agent", "binary-runtime/0.0.0-sentinel", "device-service", "memory"])
    mkdirSync(join(omo, directory), { recursive: true })
  writeFileSync(join(omo, "SENTINEL"), "the user's own omo home\n")
  writeFileSync(join(omo, "account-state", "omo-cli-sentinel.json"), JSON.stringify({ signedInAs: "the-user" }))
  writeFileSync(join(omo, "agent", "settings.json"), JSON.stringify({ defaultModel: "user/model" }))
  writeFileSync(join(omo, "omo.jsonc"), JSON.stringify({ telemetry: { enabled: false } }))
}

async function traced(name: string, root: string, command: string[], env: Record<string, string>): Promise<Run> {
  const trace = join(root, `trace-${name}.txt`)
  const child = Bun.spawn(["strace", "-f", "-qq", "-y", "-e", "trace=%file,%desc", "-o", trace, ...command], {
    cwd: join(root, "work"),
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const sentinel = join(env["HOME"] ?? "", ".omo")
  const touched = readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line.includes(`"${sentinel}"`) || line.includes(`"${sentinel}/`) || line.includes(`<${sentinel}`))
  return { name, exitCode, output: `${stdout}${stderr}`, touched }
}

async function main(): Promise<number> {
  const omo = argument("--omo")
  if (omo === undefined || !existsSync(omo)) throw new Error("--omo <path to a compiled omo binary> is required")
  const root = mkdtempSync(join(tmpdir(), "omo-home-qa-"))
  const evidence = argument("--evidence") ?? join(root, "evidence")
  mkdirSync(evidence, { recursive: true })
  const home = join(root, "home")
  const private_tmp = join(root, "tmp")
  for (const directory of [home, private_tmp, join(root, "work")]) mkdirSync(directory, { recursive: true })
  chmodSync(private_tmp, 0o700)
  seedSentinel(home)
  const before = treeDigest(join(home, ".omo"))
  const provider = join(root, "provider.mjs")
  const toolHome = join(root, "tool-home.txt")
  writeFileSync(provider, fakeProviderSource(toolHome))
  const copies = ["a", "b"].map((label) => {
    const binary = join(root, `app-${label}`, "omo")
    mkdirSync(join(root, `app-${label}`))
    copyFileSync(omo, binary)
    chmodSync(binary, 0o755)
    return { label, binary, omoHome: join(root, `app-${label}`, "omo-home") }
  })
  const [a, b] = copies
  if (a === undefined || b === undefined) throw new Error("two copies expected")
  const base = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: private_tmp, TERM: "dumb" }
  const session = ["-p", "Run the omo home probe.", "--offline", "--approve", "--no-context-files", "-e", provider]
  const model = ["--provider", "omo-home-qa", "--model", "probe"]
  const runs: Run[] = []
  runs.push(await traced("version-env", root, [a.binary, "--version"], { ...base, OMO_HOME: a.omoHome }))
  runs.push(await traced("account-show-env", root, [a.binary, "account", "show"], { ...base, OMO_HOME: a.omoHome }))
  runs.push(await traced("session-flag", root, [a.binary, "--omo-home", a.omoHome, ...session, ...model], base))
  runs.push(await traced("version-copy-b", root, [b.binary, "--version"], { ...base, OMO_HOME: b.omoHome }))
  rmSync(join(a.omoHome, "binary-runtime"), { recursive: true, force: true })
  runs.push(
    await traced("session-copy-b-after-prune-a", root, [b.binary, ...session, ...model], {
      ...base,
      OMO_HOME: b.omoHome,
    }),
  )
  const after = treeDigest(join(home, ".omo"))
  const checks = {
    sentinelUntouchedByTrace: runs.every((run) => run.touched.length === 0),
    sentinelTreeUnchanged: before === after,
    runtimeProvisionedUnderOmoHome: existsSync(join(b.omoHome, "binary-runtime")),
    sessionsUnderOmoHome: existsSync(join(b.omoHome, "agent", "sessions")),
    toolSawRealHome: existsSync(toolHome) && readFileSync(toolHome, "utf8").trim() === home,
    accountSignedOut: /"signedIn":\s*false/.test(runs[1]?.output ?? ""),
    copyBRunsAfterPruneOfA: runs[4]?.exitCode === 0,
  }
  const report = {
    omo,
    root,
    sentinelDigest: { before, after },
    runs: runs.map((run) => ({ ...run, output: run.output.slice(-2000), touched: run.touched.slice(0, 20) })),
    checks,
  }
  writeFileSync(join(evidence, "omo-home-isolation.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ evidence: join(evidence, "omo-home-isolation.json"), checks }, null, 2))
  return Object.values(checks).every(Boolean) ? 0 : 1
}

process.exitCode = await main()
