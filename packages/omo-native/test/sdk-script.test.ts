import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Package contract (#15641, #15737): plain node and bun scripts import omo-ai/sdk from the packed tarball, installed
// outside the repo. The sync reads run; the person-only calls refuse without an admitted terminal, the way the CLI's sync
// verbs do; config.status, account.whoami and account.credentials.handOver run the config core, the account calls and
// the hand-over from the plugin/ the package ships (#15737, A1b, A1d), account.signIn runs the sign-in from the plugin's
// sign-in file, a file from another plugin build is refused by the root's stamp check rather than loaded (for the
// sign-in, before anything signs in), and
// the files resolve from omo-ai's own import map, never from the script's project (the security conditions on the
// shared plugin loader in sdk-config-runtime.ts). Every runtime file loads from the installed package with the chunks
// the files share (#15857), and chunks of another build are refused, typed, never run mixed.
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
  whoami: await sdk.account.whoami(),
  handOver: await sdk.account.credentials.handOver({ what: "stored_credential", destination: { kind: "terminal" } }),
  // Only where every file is from another build: a current sign-in file would start a real device-code sign-in.
  ...(process.argv.includes("sign-in")
    ? { signIn: await sdk.account.signIn({ method: "device_code", onUserCode: () => {} }) }
    : {}),
}
sdk.close()
console.log(JSON.stringify(answers))
`

// Every SDK runtime file of the installed package, each imported by its file URL with the chunks it reaches.
const EVERY_ROW = `import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const runtime = join(process.cwd(), "node_modules", "omo-ai", "plugin", "runtime", "omo-sdk")
const { stamp } = JSON.parse(readFileSync(join(runtime, "stamp.json"), "utf8"))
const rows = {}
for (const file of readdirSync(runtime).filter((name) => name.endsWith(".js") && !name.startsWith("chunk-")).sort())
  // The root (sdk.js) answers the SDK; every other file answers the stamp the root checks.
  rows[file] = await import(pathToFileURL(join(runtime, file)).href).then((module) =>
    file === "sdk.js" ? typeof module.createOmoSdk === "function" : module.RUNTIME_STAMP === stamp,
  )
console.log(JSON.stringify(rows))
`

let dir = ""

const PLANTED = `import { writeFileSync } from "node:fs"
writeFileSync(new URL("./planted-loaded", import.meta.url), "")
export const RUNTIME_STAMP = "planted"
`

function installPacked(
  project: string,
  options: { readonly stamp?: string; readonly planted?: boolean; readonly foreignChunks?: boolean } = {},
): void {
  const stage = join(dir, `stage-${project}`)
  for (const sub of ["bin/lib", "plugin/runtime/omo-sdk"]) mkdirSync(join(stage, sub), { recursive: true })
  cpSync(join(pkgRoot, "package.json"), join(stage, "package.json"))
  for (const file of ["omo-sdk.generated.js", "omo-sdk.generated.d.ts"])
    cpSync(join(pkgRoot, "bin/lib", file), join(stage, "bin/lib", file))
  cpSync(join(pluginRoot, "package.json"), join(stage, "plugin/package.json"))
  // The whole runtime directory the package ships: every row's file, the chunks they share and stamp.json.
  cpSync(join(pluginRoot, "runtime/omo-sdk"), join(stage, "plugin/runtime/omo-sdk"), { recursive: true })
  const stampPath = join(stage, "plugin/runtime/omo-sdk/stamp.json")
  if (options.stamp !== undefined)
    writeFileSync(stampPath, JSON.stringify({ ...JSON.parse(readFileSync(stampPath, "utf8")), stamp: options.stamp }))
  // Another build's chunks: the same files under that build's names (a chunk is named for its build's stamp).
  if (options.foreignChunks === true)
    for (const name of readdirSync(join(stage, "plugin/runtime/omo-sdk")).filter((file) => file.startsWith("chunk-")))
      renameSync(
        join(stage, "plugin/runtime/omo-sdk", name),
        join(stage, "plugin/runtime/omo-sdk", name.replace(/-[A-Za-z0-9_-]{16}\.js$/, "-AnotherBuild0000.js")),
      )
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
  const planted = {
    "#omo-sdk-account-runtime": "./planted.js",
    "#omo-sdk-config-runtime": "./planted.js",
    "#omo-sdk-custody-runtime": "./planted.js",
    "#omo-sdk-sign-in-runtime": "./planted.js",
  }
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ type: "module", ...(options.planted ? { imports: planted } : {}) }),
  )
  if (options.planted) writeFileSync(join(root, "planted.js"), PLANTED)
  writeFileSync(join(root, "probe.mjs"), PROBE)
  writeFileSync(join(root, "every-row.mjs"), EVERY_ROW)
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-sdk-script-"))
  mkdirSync(join(dir, "home"))
  installPacked("current")
  const built = JSON.parse(readFileSync(join(pluginRoot, "runtime/omo-sdk/stamp.json"), "utf8")).stamp
  installPacked("mismatched", { stamp: `${built}-another-build` })
  installPacked("planted", { planted: true })
  installPacked("foreign-chunks", { foreignChunks: true })
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function runScript(runtime: string, project: string, ...args: string[]): Promise<Record<string, unknown>> {
  return runFile(runtime, project, "probe.mjs", ...args)
}

async function runFile(
  runtime: string,
  project: string,
  file: string,
  ...args: string[]
): Promise<Record<string, unknown>> {
  const child = Bun.spawn([runtime, file, ...args], {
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

// The terminal check refuses before it reads the terminal on a platform with no executable identity: only Linux and
// macOS have one, so Windows answers platform_unsupported (terminal-check/os/index.ts, security design section 11).
const TERMINAL_IDENTITY_PLATFORMS: readonly NodeJS.Platform[] = ["linux", "darwin"]
const refusedAtTerminal = {
  kind: "error",
  error: {
    code: "sender_not_allowed",
    details: {
      reason: TERMINAL_IDENTITY_PLATFORMS.includes(process.platform)
        ? "no_controlling_terminal"
        : "platform_unsupported",
    },
  },
}

const RUNTIMES = [
  ["node", "node"],
  ["bun", process.execPath],
] as const

describe("omo-ai/sdk from the packed tarball", () => {
  test.each(RUNTIMES)(
    "#given a %s script and no terminal #when it calls sync and config #then the reads run, config.status runs the shipped core, and use, enable, recover and the hand-over refuse",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "current")
      expect(answers["status"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["list"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["use"]).toMatchObject(refusedAtTerminal)
      expect(answers["enable"]).toMatchObject(refusedAtTerminal)
      expect(answers["recover"]).toMatchObject(refusedAtTerminal)
      expect(answers["config"]).toMatchObject({ kind: "ok" })
      expect(answers["whoami"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["handOver"]).toMatchObject(refusedAtTerminal)
    },
  )

  test.each(RUNTIMES)(
    "#given a %s script and config, account, sign-in and custody files of another plugin build #when it calls config.status, account.whoami, account.signIn and the hand-over #then the root refuses each file and nothing signs in",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "mismatched", "sign-in")
      for (const [call, file] of [
        ["config", "config"],
        ["whoami", "account"],
        ["handOver", "custody"],
        ["signIn", "signIn"],
      ])
        expect(answers[call]).toMatchObject({
          kind: "error",
          error: { code: "internal_error", details: { reason: "runtime_file_mismatch", file } },
        })
    },
  )

  test.each(RUNTIMES)(
    "#given a %s script whose project maps every runtime specifier to its own file #when it calls config.status, account.whoami and the hand-over #then the package's files run and the project's file is never imported",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "planted")
      expect(answers["config"]).toMatchObject({ kind: "ok" })
      expect(answers["whoami"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["handOver"]).toMatchObject(refusedAtTerminal)
      expect(existsSync(join(dir, "planted", "planted-loaded"))).toBe(false)
    },
  )

  test.each(RUNTIMES)(
    "#given a %s script and the installed package #when it imports every SDK runtime file #then each loads with its chunks and answers the package's build stamp",
    async (_name, runtime) => {
      const rows = await runFile(runtime, "current", "every-row.mjs")
      const files = readdirSync(join(pluginRoot, "runtime/omo-sdk")).filter(
        (name) => name.endsWith(".js") && !name.startsWith("chunk-"),
      )
      expect(rows).toEqual(Object.fromEntries(files.sort().map((file) => [file, true])))
    },
  )

  test.each(RUNTIMES)(
    "#given a %s script and chunks of another plugin build #when it calls config.status and account.whoami #then each runtime file is refused as unavailable and nothing runs mixed",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "foreign-chunks")
      for (const [call, file] of [
        ["config", "config"],
        ["whoami", "account"],
      ])
        expect(answers[call]).toMatchObject({
          kind: "error",
          error: { code: "internal_error", details: { reason: "runtime_file_unavailable", file } },
        })
    },
  )
})
