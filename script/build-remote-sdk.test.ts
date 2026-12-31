import { describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix, relative, sep, win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { buildSdkBundles, emitDeclarations, indexedFiles, OUTPUTS, staleArtifacts } from "./build-remote-sdk"

const root = fileURLToPath(new URL("..", import.meta.url))
const lib = join(root, "packages/omo-native/bin/lib")

// A script outside the repo: omo-ai installed in node_modules with only what the package ships for ./remote.
// Each @ts-expect-error must be a real error and nothing else may fail, with the shipped declarations checked
// (skipLibCheck off): an `any` leak or a declaration that does not resolve makes tsc exit non-zero.
const PROBE = `import { handleOf, openRemote, REMOTE_CODES, type Remote, type RemoteFailure } from "omo-ai/remote"
const remote: Remote = openRemote({ stateDir: "/nonexistent", engine: { agentDir: "/agent", socket: "/operator" } })
// @ts-expect-error not a member of the client
remote.definitelyNotAMember()
// @ts-expect-error a handle takes a device and a session, both strings
handleOf(1, 2)
// @ts-expect-error openRemote returns a client, not a number
const notANumber: number = openRemote()
const devices = await remote.devices.list()
if (devices.kind === "ok") {
  const name: string = devices.value[0]?.name ?? ""
  console.log(name, notANumber)
} else {
  const failure: RemoteFailure = devices
  const known: boolean = REMOTE_CODES.includes(failure.code)
  console.log(known, failure.next_action)
}
remote.close()
`

// The same for omo-ai/sdk (#15641): the published root's sync calls and its endpoint option type-check in a project with
// no typebox installed, and the root takes no ports from its caller.
const SDK_PROBE = `import { createOmoSdk, type OmoSdk, type SyncStatusReport } from "omo-ai/sdk"
const sdk: OmoSdk = createOmoSdk({ endpoint: { socket: "/tmp/omo.sock", key_root: "/tmp/keys" } })
// @ts-expect-error the published root takes no ports
createOmoSdk({ ports: {} })
// @ts-expect-error an endpoint names paths only
createOmoSdk({ endpoint: { socket: 1 } })
const status = await sdk.sync.status()
if (status.kind === "ok") {
  const report: SyncStatusReport = status.value
  console.log(report.account)
} else console.log(status.error.code, status.error.next_action)
const waiting = await sdk.sync.ownership.list({ repo: "memory" })
if (waiting.kind === "ok") console.log(waiting.value.waiting.length)
sdk.close()
`

const SUBPATHS = { remote: { name: "remote-sdk", probe: PROBE }, sdk: { name: "omo-sdk", probe: SDK_PROBE } } as const

const consumerTypecheck = (subpath: keyof typeof SUBPATHS, moduleResolution: "nodenext" | "bundler") => {
  const { name, probe } = SUBPATHS[subpath]
  const dir = mkdtempSync(join(tmpdir(), `omo-${name}-consumer-`))
  try {
    const pkg = join(dir, "node_modules/omo-ai")
    mkdirSync(join(pkg, "bin/lib"), { recursive: true })
    cpSync(join(lib, `${name}-types`), join(pkg, `bin/lib/${name}-types`), { recursive: true })
    for (const file of [`${name}.generated.js`, `${name}.generated.d.ts`])
      cpSync(join(lib, file), join(pkg, "bin/lib", file))
    cpSync(join(root, "packages/omo-native/package.json"), join(pkg, "package.json"))
    symlinkSync(join(root, "node_modules/@types"), join(dir, "node_modules/@types"))
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }))
    expect(existsSync(join(dir, "node_modules/typebox"))).toBe(false)
    writeFileSync(join(dir, "probe.ts"), probe)
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: moduleResolution === "nodenext" ? "nodenext" : "esnext",
          moduleResolution,
          target: "esnext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ["node"],
        },
        files: ["probe.ts"],
      }),
    )
    const run = Bun.spawnSync([join(root, "node_modules/.bin/tsc"), "-p", join(dir, "tsconfig.json")], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    return { code: run.exitCode, output: `${run.stdout.toString()}${run.stderr.toString()}` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Published-types contract (#15641): the omo SDK's namespace types are read from leaf files, so the declarations omo-ai
// will publish for them reach no npm dependency and not the engine. The thread contract's types (results, plain inputs,
// the resume answer, the located thread) are leaves too, ready for the threads namespace; the rest of the SDK contract
// joins later.
const SDK_CONTRACT_LEAVES = [
  "omo-senpi/src/components/omo-sdk/access-types.ts",
  "omo-senpi/src/components/omo-sdk/account/types.ts",
  "omo-senpi/src/components/omo-sdk/config/types.ts",
  "omo-senpi/src/components/omo-sdk/device-service/types.ts",
  "omo-senpi/src/components/omo-sdk/devices/types.ts",
  "omo-senpi/src/components/thread/contracts/param-types.ts",
  "omo-senpi/src/components/thread/contracts/results.ts",
  "omo-senpi/src/components/thread/control/resume-types.ts",
  "omo-senpi/src/components/thread/sdk-core/located-types.ts",
]

describe("the omo SDK's published namespace types", () => {
  test("#given the access, account, config, device-service, devices and thread contract leaf types #when their declarations are emitted #then every one resolves from omo-ai alone", async () => {
    const emitted = await emitDeclarations(SDK_CONTRACT_LEAVES.map((leaf) => join(root, "packages", leaf)))
    for (const leaf of SDK_CONTRACT_LEAVES)
      expect(emitted.has(leaf.replace(/\.ts$/, ".d.ts").split("/").join(sep))).toBe(true)
  })

  // #15784 (package contract): the Windows owner-only pass loads bun:ffi at runtime only; the types omo-ai publishes for
  // it must not import anything from bun:, which a node or TypeScript consumer cannot resolve.
  test("#given the owner-only module and its in-process Win32 pass #when their declarations are emitted #then none imports from bun:", async () => {
    const emitted = await emitDeclarations([join(root, "packages", "device-service-core/src/owner-only.ts")])
    expect(emitted.has(join("device-service-core", "src", "release", "windows-dacl-ffi.d.ts"))).toBe(true)
    const bunImports = [...emitted]
      .filter(([, text]) => /(?:from\s+|import\(\s*)["']bun:/.test(text))
      .map(([path]) => path)
    expect(bunImports).toEqual([])
  })
})

describe("omo-ai SDK builds", () => {
  // Package size contract (#15641): omo-ai/sdk serves the shipped surface and the launcher cores, so its bundle reaches no
  // module of the thread component's implementation, the graph the thread namespace would add to every install. The root's
  // call table still validates the thread rows' inputs, so the thread contract schemas and error codes stay (~17 KB).
  const THREAD_CONTRACT = /omo-senpi\/src\/components\/thread\/(?:contracts\/|errors\.ts$)/
  test("#given the omo-ai/sdk entry #when it is bundled #then no thread implementation module is in it", async () => {
    const row = OUTPUTS.find((output) => output.name === "omo-sdk")
    const built = await Bun.build({
      entrypoints: [join(root, "packages/omo-native/sdk.ts")],
      target: "node",
      format: "esm",
      metafile: true,
      external: [...(row?.external ?? [])],
      define: { ...row?.define },
    })
    expect(built.success).toBe(true)
    const inputs = Object.keys(built.metafile?.inputs ?? {})
    expect(inputs.length).toBeGreaterThan(0)
    const thread = inputs.filter((path) => path.includes("omo-senpi/src/components/thread/"))
    expect(thread.filter((path) => !THREAD_CONTRACT.test(path))).toEqual([])
    // The engine package is the runtime the launcher spawns, never a library a script bundles (~8.9 MB of dist chunks).
    expect(inputs.filter((path) => /@code-yeongyu[/+]senpi/.test(path))).toEqual([])
  })

  test("#given the omo-ai/remote entry #when it is bundled #then no typebox module is in it", async () => {
    const built = await Bun.build({
      entrypoints: [join(root, "packages/omo-native/remote-sdk.ts")],
      external: [...(OUTPUTS.find((output) => output.name === "remote-sdk")?.external ?? [])],
      target: "node",
      format: "esm",
      metafile: true,
    })
    expect(built.success).toBe(true)
    const inputs = Object.keys(built.metafile?.inputs ?? {})
    expect(inputs.length).toBeGreaterThan(0)
    expect(inputs.filter((path) => /(?:^|[/\\])typebox(?:[@/\\]|$)/.test(path))).toEqual([])
  })

  test("every bundle and its declarations match their source", async () => {
    await buildSdkBundles(true)
  })

  // --check judges what a commit ships, git's index, never the working tree (#15186): a car checkout without the
  // generated outputs reports them stale instead of crashing, and an install's prepare build that rewrote the tree
  // cannot make stale committed bytes look current.
  // Every key is built with the platform's path module (backslashes on Windows), so the comparison runs with both.
  const BUILT = { "types/a.d.ts": "export {}\n", "bundle.js": "new" } as const
  const ROWS = [
    ["current", BUILT, []],
    ["nothing indexed (a car without the outputs)", {}, ["types/a.d.ts", "bundle.js"]],
    ["an artifact indexed with other bytes", { ...BUILT, "bundle.js": "old" }, ["bundle.js"]],
    ["a declaration built but never added", { "bundle.js": "new" }, ["types/a.d.ts"]],
    ["an indexed declaration the build no longer emits", { ...BUILT, "types/gone.d.ts": "" }, ["types/gone.d.ts"]],
    ["a sibling folder whose name starts with the types folder's", { ...BUILT, "types-old/b.d.ts": "" }, []],
  ] as const
  const PLATFORMS = [
    ["posix", posix, "/repo"],
    ["win32", win32, "C:\\repo"],
  ] as const
  test.each(
    PLATFORMS.flatMap(([platform, paths, base]) => ROWS.map((row) => [platform, ...row, paths, base] as const)),
  )("#given %s paths and %s #when compared #then the stale paths are listed", (_, __, index, expected, paths, base) => {
    const at = (path: string) => paths.join(base, path)
    const artifacts = new Map(Object.entries(BUILT).map(([path, text]) => [at(path), text]))
    const indexed = new Map(Object.entries(index).map(([path, text]) => [at(path), text]))
    const stale = staleArtifacts(artifacts, at("types"), indexed, paths)
    expect(stale.map((path) => paths.relative(base, path).split(paths.sep).join("/"))).toEqual([...expected])
  })

  test("#given stale bytes committed and fresh bytes rebuilt but not committed #when the index is read #then the output is stale", async () => {
    const repo = mkdtempSync(join(tmpdir(), "omo-remote-sdk-index-"))
    try {
      const run = (...args: string[]) => {
        const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo })
        expect(done.exitCode).toBe(0)
      }
      run("init", "-q")
      mkdirSync(join(repo, "lib/types"), { recursive: true })
      writeFileSync(join(repo, "lib/types/a.d.ts"), "export {} // stale\n")
      run("add", "-A")
      run("commit", "-q", "-m", "stale")
      writeFileSync(join(repo, "lib/types/a.d.ts"), "export {}\n")
      const artifacts = new Map([[join(repo, "lib/types/a.d.ts"), "export {}\n"]])
      const indexed = await indexedFiles(repo, join(repo, "lib"))
      expect(staleArtifacts(artifacts, join(repo, "lib/types"), indexed).map((path) => relative(repo, path))).toEqual([
        join("lib", "types", "a.d.ts"),
      ])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  for (const subpath of ["remote", "sdk"] as const)
    for (const moduleResolution of ["nodenext", "bundler"] as const)
      test(`#given omo-ai installed in a bare project with no typebox #when its ${moduleResolution} consumer of omo-ai/${subpath} type-checks with skipLibCheck off #then the shipped declarations resolve and type the API`, () => {
        expect(consumerTypecheck(subpath, moduleResolution)).toEqual({ code: 0, output: "" })
      })
})
