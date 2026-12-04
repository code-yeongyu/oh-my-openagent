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

// The plugin root the installed package ships (the one eval cells import through OMO_SDK_ROOT), called once per
// namespace whose first checked call loads the call table and the schema check.
const PLUGIN_ROOT_PROBE = `import { join } from "node:path"
import { pathToFileURL } from "node:url"
const root = join(process.cwd(), "node_modules", "omo-ai", "plugin", "runtime", "omo-sdk", "sdk.js")
const { createOmoSdk } = await import(pathToFileURL(root).href)
const sdk = createOmoSdk({ env: {}, cwd: process.cwd(), home: process.cwd() })
const answers = { status: await sdk.sync.status(), config: await sdk.config.status(), whoami: await sdk.account.whoami() }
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

// The chunks the plugin root loads by its two literal lazy import()s (the call table and the schema check, #15857): each
// one, renamed to another build's stamp on its own, must leave the root answering a typed refusal, never a thrown import
// or a call that runs without its input check.
const LAZY_ROOT_CHUNKS = [
  ...new Set(
    [
      ...readFileSync(join(pluginRoot, "runtime/omo-sdk/sdk.js"), "utf8").matchAll(
        /\{(?:ROOT_CALLS|inputAccepts):[^}]*\}=await\(?import\("\.\/(chunk-[^"]+\.js)"\)/g,
      ),
    ].map(([, chunk]) => chunk ?? ""),
  ),
]

const PLANTED = `import { writeFileSync } from "node:fs"
writeFileSync(new URL("./planted-loaded", import.meta.url), "")
export const RUNTIME_STAMP = "planted"
`

function installPacked(
  project: string,
  options: {
    readonly stamp?: string
    readonly planted?: boolean
    readonly foreignChunks?: boolean
    readonly foreignChunk?: string
  } = {},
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
  // One chunk of another build: the same file under that build's name, every other file left as built.
  if (options.foreignChunk !== undefined)
    renameSync(
      join(stage, "plugin/runtime/omo-sdk", options.foreignChunk),
      join(
        stage,
        "plugin/runtime/omo-sdk",
        options.foreignChunk.replace(/-[A-Za-z0-9_-]{16}\.js$/, "-AnotherBuild0000.js"),
      ),
    )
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
  writeFileSync(join(root, "plugin-root.mjs"), PLUGIN_ROOT_PROBE)
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-sdk-script-"))
  mkdirSync(join(dir, "home"))
  installPacked("current")
  const built = JSON.parse(readFileSync(join(pluginRoot, "runtime/omo-sdk/stamp.json"), "utf8")).stamp
  installPacked("mismatched", { stamp: `${built}-another-build` })
  installPacked("planted", { planted: true })
  installPacked("foreign-chunks", { foreignChunks: true })
  for (const [index, chunk] of LAZY_ROOT_CHUNKS.entries())
    installPacked(`foreign-lazy-${index}`, { foreignChunk: chunk })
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

// The terminal check reads executable identity from /proc on Linux and through bun:ffi (libproc and the code signature) on
// macOS. Where it cannot read it, it refuses with platform_unsupported before anything else is read: on Windows (no
// definition of executable identity, security design section 11) and under node on macOS (no bun:ffi). Node also has no
// OS credential API (Bun.secrets), so off Linux, where no file store stands in, a read of the stored sign-in answers the
// keychain as unavailable to this process (account-core keystore), never signed_out.
const terminalRefusal = (reason: string) => ({
  kind: "error",
  error: { code: "sender_not_allowed", details: { reason } },
})
const keychainUnavailable = {
  kind: "error",
  error: { code: "credential_store_unavailable", details: { reason: "keychain_unavailable" } },
}
const signedOut = { kind: "error", error: { code: "signed_out" } }
const identityReadable = (runtime: string, platform: NodeJS.Platform) =>
  platform === "linux" || (platform === "darwin" && runtime !== "node")
const personOnlyAnswer = (runtime: string, platform: NodeJS.Platform = process.platform) =>
  terminalRefusal(identityReadable(runtime, platform) ? "no_controlling_terminal" : "platform_unsupported")
const whoamiAnswer = (runtime: string, platform: NodeJS.Platform = process.platform) =>
  runtime === "node" && platform !== "linux" ? keychainUnavailable : signedOut
// The hand-over opens the credential store before its terminal check on macOS, so under node there it answers the
// keychain refusal; elsewhere the terminal check answers first.
const handOverAnswer = (runtime: string, platform: NodeJS.Platform = process.platform) =>
  runtime === "node" && platform === "darwin" ? keychainUnavailable : personOnlyAnswer(runtime, platform)

const RUNTIMES = [
  ["node", "node"],
  ["bun", process.execPath],
] as const

describe("omo-ai/sdk from the packed tarball", () => {
  test.each(RUNTIMES)(
    "#given a %s script and no terminal #when it calls sync and config #then the reads run, config.status runs the shipped core, and use, enable, recover and the hand-over refuse",
    async (_name, runtime) => {
      const answers = await runScript(runtime, "current")
      expect(answers["status"]).toMatchObject(signedOut)
      expect(answers["list"]).toMatchObject(signedOut)
      expect(answers["use"]).toMatchObject(personOnlyAnswer(runtime))
      expect(answers["enable"]).toMatchObject(personOnlyAnswer(runtime))
      expect(answers["recover"]).toMatchObject(personOnlyAnswer(runtime))
      expect(answers["config"]).toMatchObject({ kind: "ok" })
      expect(answers["whoami"]).toMatchObject(whoamiAnswer(runtime))
      expect(answers["handOver"]).toMatchObject(handOverAnswer(runtime))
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
      expect(answers["whoami"]).toMatchObject(whoamiAnswer(runtime))
      expect(answers["handOver"]).toMatchObject(handOverAnswer(runtime))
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

  test("#given the built root #then it loads the call table and the schema check as chunks by literal import()", () => {
    expect(LAZY_ROOT_CHUNKS.length).toBe(2)
  })

  for (const index of LAZY_ROOT_CHUNKS.keys())
    test.each(RUNTIMES)(
      `#given a %s script and the root's lazy chunk ${index} of another plugin build #when it calls sync, config and account #then each answers runtime_file_unavailable for the root, typed`,
      async (_name, runtime) => {
        const answers = await runFile(runtime, `foreign-lazy-${index}`, "plugin-root.mjs")
        for (const call of ["status", "config", "whoami"])
          expect(answers[call]).toMatchObject({
            kind: "error",
            error: { code: "internal_error", details: { reason: "runtime_file_unavailable", file: "root" } },
          })
      },
    )

  // Node on macOS, on every leg: the platform a node script reports is macOS (the preload sets process.platform before
  // the package loads), so the macOS branches run under a runtime with neither bun:ffi nor Bun.secrets, as they do for a
  // node script on a Mac. Each call answers typed: the person-only calls refuse at the terminal check, the sign-in read
  // and the hand-over (which opens the store first) answer the keychain as unavailable, and nothing throws.
  test("#given a node script on macOS #when it calls sync, config, account and the hand-over #then each answers typed, the terminal check refusing as platform_unsupported", async () => {
    writeFileSync(
      join(dir, "current", "as-macos.mjs"),
      'Object.defineProperty(process, "platform", { value: "darwin" })\n',
    )
    const answers = await runFile("node", "current", "--import=./as-macos.mjs", "probe.mjs")
    expect(answers).toMatchObject({
      status: signedOut,
      list: signedOut,
      use: personOnlyAnswer("node", "darwin"),
      enable: personOnlyAnswer("node", "darwin"),
      recover: personOnlyAnswer("node", "darwin"),
      config: { kind: "ok" },
      whoami: whoamiAnswer("node", "darwin"),
      handOver: handOverAnswer("node", "darwin"),
    })
  })
})
