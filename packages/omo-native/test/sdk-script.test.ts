import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Package contract (#15641, #15737): plain node and bun scripts import omo-ai/sdk from the packed tarball, installed
// outside the repo. The sync reads run; the person-only calls refuse without an admitted terminal, the way the CLI's sync
// verbs do; config.status runs the config core from the plugin/ the package ships, and a config file from another
// plugin build is refused by the root's stamp check rather than loaded.
const pkgRoot = join(import.meta.dir, "..")
const repoRoot = join(pkgRoot, "..", "..")
const pluginRoot = join(repoRoot, "packages", "omo-senpi", "plugin")
const PROBE = `import { createOmoSdk } from "omo-ai/sdk"
const sdk = createOmoSdk({ env: {} })
const answers = {
  status: await sdk.sync.status(),
  list: await sdk.sync.ownership.list(),
  use: await sdk.sync.ownership.use({ files: 0 }),
  enable: await sdk.sync.enable({ onCode: () => {}, confirm: () => true }),
  recover: await sdk.sync.recover({ confirm: () => true }),
  config: await sdk.config.status(),
}
sdk.close()
console.log(JSON.stringify(answers))
`

let dir = ""

function installPacked(project: string, stamp?: string): void {
  const stage = join(dir, `stage-${project}`)
  for (const sub of ["bin/lib", "plugin/runtime/omo-sdk"]) mkdirSync(join(stage, sub), { recursive: true })
  cpSync(join(pkgRoot, "package.json"), join(stage, "package.json"))
  for (const file of ["omo-sdk.generated.js", "omo-sdk.generated.d.ts"])
    cpSync(join(pkgRoot, "bin/lib", file), join(stage, "bin/lib", file))
  cpSync(join(pluginRoot, "package.json"), join(stage, "plugin/package.json"))
  for (const file of ["config.js", "stamp.json"])
    cpSync(join(pluginRoot, "runtime/omo-sdk", file), join(stage, "plugin/runtime/omo-sdk", file))
  if (stamp !== undefined) writeFileSync(join(stage, "plugin/runtime/omo-sdk/stamp.json"), JSON.stringify({ stamp }))
  const packed = Bun.spawnSync(["npm", "pack", "--silent", "--ignore-scripts", "--pack-destination", dir], {
    cwd: stage,
    env: { PATH: process.env["PATH"] ?? "", HOME: join(dir, "home") },
  })
  expect(packed.exitCode).toBe(0)
  const tarball = join(dir, packed.stdout.toString().trim().split("\n").at(-1) ?? "")
  const root = join(dir, project)
  const installed = join(root, "node_modules/omo-ai")
  mkdirSync(installed, { recursive: true })
  expect(Bun.spawnSync(["tar", "-xzf", tarball, "-C", installed, "--strip-components=1"]).exitCode).toBe(0)
  rmSync(tarball)
  for (const dependency of ["jsonc-parser", "zod"])
    symlinkSync(join(repoRoot, "node_modules", dependency), join(root, "node_modules", dependency))
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
  writeFileSync(join(root, "probe.mjs"), PROBE)
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-sdk-script-"))
  mkdirSync(join(dir, "home"))
  installPacked("current")
  const built = JSON.parse(readFileSync(join(pluginRoot, "runtime/omo-sdk/stamp.json"), "utf8")).stamp
  installPacked("mismatched", `${built}-another-build`)
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function runScript(runtime: string, project: string): Promise<Record<string, unknown>> {
  const child = Bun.spawn([runtime, "probe.mjs"], {
    cwd: join(dir, project),
    env: { PATH: process.env["PATH"] ?? "", HOME: join(dir, "home"), USERPROFILE: join(dir, "home") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  return JSON.parse(stdout)
}

const refusedAtTerminal = {
  kind: "error",
  error: { code: "sender_not_allowed", details: { reason: "no_controlling_terminal" } },
}

const RUNTIMES = [
  ["node", "node"],
  ["bun", process.execPath],
] as const

describe("omo-ai/sdk from the packed tarball", () => {
  test.each(RUNTIMES)(
    "#given a %s script and no terminal #when it calls sync and config #then the reads run, config.status runs the shipped core, and use, enable and recover refuse",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "current")
      expect(answers["status"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["list"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["use"]).toMatchObject(refusedAtTerminal)
      expect(answers["enable"]).toMatchObject(refusedAtTerminal)
      expect(answers["recover"]).toMatchObject(refusedAtTerminal)
      expect(answers["config"]).toMatchObject({ kind: "ok" })
    },
  )

  test.each(RUNTIMES)(
    "#given a %s script and a config file of another plugin build #when it calls config.status #then the root refuses the file",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "mismatched")
      expect(answers["config"]).toMatchObject({
        kind: "error",
        error: { code: "internal_error", details: { reason: "runtime_file_mismatch", file: "config" } },
      })
    },
  )
})
