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
// shared plugin loader in sdk-config-runtime.ts).
const pkgRoot = join(import.meta.dir, "..")
const repoRoot = join(pkgRoot, "..", "..")
const pluginRoot = join(repoRoot, "packages", "omo-senpi", "plugin")
const PROBE = `import { createOmoSdk } from "omo-ai/sdk"
const sdk = createOmoSdk({ api: \`https://\${crypto.randomUUID()}.invalid\`, env: {} })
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

// The chunk the plugin root loads by its one literal lazy loader, the input check that admits every call (root/assemble.ts
// `validation`, #15857): renamed to another build's stamp, it must leave the root answering a typed refusal, never a thrown
// import or a call that runs without its input check.
const LAZY_ROOT_CHUNKS = [
  ...new Set(
    [
      ...readFileSync(join(pluginRoot, "runtime/omo-sdk/sdk.js"), "utf8").matchAll(
        /=\(\)=>import\("\.\/(chunk-[^"]+\.js)"\)/g,
      ),
    ].map(([, chunk]) => chunk ?? ""),
  ),
]

const PLANTED = `import { writeFileSync } from "node:fs"
writeFileSync(new URL("./planted-loaded", import.meta.url), "")
export const RUNTIME_STAMP = "planted"
`

function packSdk(): string {
  const stage = join(dir, "stage")
  for (const sub of ["bin/lib", "plugin/runtime/omo-sdk"]) mkdirSync(join(stage, sub), { recursive: true })
  cpSync(join(pkgRoot, "package.json"), join(stage, "package.json"))
  for (const file of ["omo-sdk.generated.js", "omo-sdk.generated.d.ts"])
    cpSync(join(pkgRoot, "bin/lib", file), join(stage, "bin/lib", file))
  cpSync(join(pluginRoot, "package.json"), join(stage, "plugin/package.json"))
  // The whole runtime directory the package ships: every row's file, the chunks they share and stamp.json (#15857).
  cpSync(join(pluginRoot, "runtime/omo-sdk"), join(stage, "plugin/runtime/omo-sdk"), { recursive: true })
  const packed = Bun.spawnSync(["npm", "pack", "--silent", "--ignore-scripts", "--pack-destination", dir], {
    cwd: stage,
    env: { PATH: process.env["PATH"] ?? "", HOME: join(dir, "home") },
  })
  expect(packed.exitCode).toBe(0)
  return join(dir, packed.stdout.toString().trim().split("\n").at(-1) ?? "")
}

function installPacked(
  tarball: string,
  project: string,
  options: {
    readonly stamp?: string
    readonly planted?: boolean
    readonly foreignChunks?: boolean
    readonly foreignChunk?: string
  } = {},
): void {
  const root = join(dir, project)
  const installed = join(root, "node_modules/omo-ai")
  mkdirSync(installed, { recursive: true })
  expect(Bun.spawnSync(["tar", "-xzf", tarball, "-C", installed, "--strip-components=1"]).exitCode).toBe(0)
  const runtime = join(installed, "plugin/runtime/omo-sdk")
  const stampPath = join(runtime, "stamp.json")
  if (options.stamp !== undefined)
    writeFileSync(stampPath, JSON.stringify({ ...JSON.parse(readFileSync(stampPath, "utf8")), stamp: options.stamp }))
  // Another build's chunks: the same files under that build's names (a chunk is named for its build's stamp); with
  // `foreignChunk`, that one chunk only, every other file left as built.
  const foreign = (name: string) => name.replace(/-[A-Za-z0-9_-]{16}\.js$/, "-AnotherBuild0000.js")
  if (options.foreignChunk !== undefined)
    renameSync(join(runtime, options.foreignChunk), join(runtime, foreign(options.foreignChunk)))
  if (options.foreignChunks === true)
    for (const name of readdirSync(runtime).filter((file) => file.startsWith("chunk-")))
      renameSync(join(runtime, name), join(runtime, foreign(name)))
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
  const tarball = packSdk()
  installPacked(tarball, "current")
  const built = JSON.parse(readFileSync(join(pluginRoot, "runtime/omo-sdk/stamp.json"), "utf8")).stamp
  installPacked(tarball, "mismatched", { stamp: `${built}-another-build` })
  installPacked(tarball, "planted", { planted: true })
  installPacked(tarball, "foreign-chunks", { foreignChunks: true })
  for (const [index, chunk] of LAZY_ROOT_CHUNKS.entries())
    installPacked(tarball, `foreign-lazy-${index}`, { foreignChunk: chunk })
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
  const home = join(dir, "home")
  // The custody marker is bound to DOMAIN\user. Dropping USERDOMAIN makes each audited call repeat
  // the verified Windows ACL pass. Keep OS process-launch inputs, not the caller's SDK configuration.
  const windowsEnv =
    process.platform === "win32"
      ? Object.fromEntries(
          ["USERDOMAIN", "SystemRoot", "windir", "ComSpec", "PATHEXT"].flatMap((key) =>
            process.env[key] === undefined ? [] : [[key, process.env[key]]],
          ),
        )
      : {}
  const child = Bun.spawn([runtime, file, ...args], {
    cwd: join(dir, project),
    env: { ...windowsEnv, PATH: process.env["PATH"] ?? "", HOME: home, USERPROFILE: home, TMP: dir, TEMP: dir },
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

// Plain Node has no OS credential API. Only Linux supports a private file store instead.
const whoamiCode = (runtime: string) =>
  runtime === "node" && process.platform !== "linux" ? "credential_store_unavailable" : "signed_out"

describe("omo-ai/sdk from the packed tarball", () => {
  test.each(RUNTIMES)(
    "#given a %s script and no terminal #when it calls sync and config #then the reads run, config.status runs the shipped core, and use, enable, recover and the hand-over refuse",
    async (name, runtime) => {
      const answers = await runScript(runtime, "current")
      expect(answers["status"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["list"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["use"]).toMatchObject(refusedAtTerminal)
      expect(answers["enable"]).toMatchObject(refusedAtTerminal)
      expect(answers["recover"]).toMatchObject(refusedAtTerminal)
      expect(answers["config"]).toMatchObject({ kind: "ok" })
      expect(answers["whoami"]).toMatchObject({ kind: "error", error: { code: whoamiCode(name) } })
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
    async (name, runtime) => {
      const answers = await runScript(runtime, "planted")
      expect(answers["config"]).toMatchObject({ kind: "ok" })
      expect(answers["whoami"]).toMatchObject({ kind: "error", error: { code: whoamiCode(name) } })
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

  test("#given the built root #then it loads its input check as a chunk by a literal import()", () => {
    expect(LAZY_ROOT_CHUNKS.length).toBe(1)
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
})
