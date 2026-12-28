import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path"
import { describe, expect, test } from "bun:test"

import {
  buildChildArgs,
  buildModelCatalogArgs,
  buildRpcSpawn,
  detectBunBinary,
  detectCompiledEngine,
  readEngineVersionFromResolvePaths,
  readRunningEngineVersion,
  resolveChildSessionDir,
  resolveSenpiExecutable,
} from "./spawn"

const SESSION_DIR_ENV = "SENPI_CODING_AGENT_SESSION_DIR"

const baseSpec = {
  task_id: "st_1a2b3c4d",
  cwd: "/tmp/project",
  state_dir: "/tmp/project/.omo/senpi-task",
  prompt: "do the work",
} as const

// A runtime that never finds a real executable, isolating the fallback path deterministically.
const noExecutable = { resolveSenpiExecutable: () => null }
// A runtime that always resolves a fixed executable, isolating the executable-preferred path.
const withExecutable = (path: string) => ({ resolveSenpiExecutable: () => path })

function extensionArgs(args: readonly string[]): readonly string[] {
  const extensions: string[] = []
  for (let index = 0; index < args.length - 1; index += 1) {
    const value = args[index + 1]
    if (args[index] === "--extension" && value !== undefined) extensions.push(value)
  }
  return extensions
}

describe("detectBunBinary", () => {
  test("#given a bun virtual-fs url #when detecting #then it reports a bun binary", () => {
    // given / when / then
    expect(detectBunBinary("file:///$bunfs/root/index.js")).toBe(true)
    expect(detectBunBinary("file:///~BUN/root/index.js")).toBe(true)
    expect(detectBunBinary("file:///%7EBUN/root/index.js")).toBe(true)
  })

  test("#given a plain file url #when detecting #then it is not a bun binary", () => {
    // given / when / then
    expect(detectBunBinary("file:///Users/me/project/index.js")).toBe(false)
  })
})

describe("resolveChildSessionDir", () => {
  test("#given a state dir and task id #when resolving #then the session dir nests under sessions/<id>/", () => {
    // when
    const dir = resolveChildSessionDir(baseSpec.state_dir, baseSpec.task_id)

    // then
    expect(isAbsolute(dir)).toBe(true)
    expect(dir.startsWith(join(baseSpec.state_dir, "sessions", baseSpec.task_id))).toBe(true)
    expect(dir.endsWith(sep)).toBe(true)
  })
})

describe("resolveSenpiExecutable", () => {
  const runtime = {
    isBunBinary: false as boolean,
    execPath: "/usr/bin/node",
    platform: "linux" as NodeJS.Platform,
    parentEnv: {} as NodeJS.ProcessEnv,
    resolveRpcEntry: () => "/rpc-entry.js",
  }

  test("#given SENPI_BIN pointing at an existing absolute path #when resolving #then it is used verbatim", () => {
    // given: this test file itself is a guaranteed-existing absolute path
    const existing = import.meta.path
    // when
    const resolved = resolveSenpiExecutable({ ...runtime, parentEnv: { SENPI_BIN: existing } })
    // then
    expect(resolved).toBe(existing)
  })

  test("#given SENPI_BIN pointing at a missing absolute path #when resolving #then it is null (no silent PATH fallthrough)", () => {
    // when
    const resolved = resolveSenpiExecutable({ ...runtime, parentEnv: { SENPI_BIN: "/definitely/missing/senpi" } })
    // then
    expect(resolved).toBeNull()
  })

  test("#given a relative SENPI_BIN #when resolving #then the validated executable is returned as a canonical absolute path", () => {
    const root = mkdtempSync(join(tmpdir(), "senpi-relative-override-"))
    const executable = join(root, "senpi")
    writeFileSync(executable, "")
    try {
      const override = relative(process.cwd(), executable)
      const resolved = resolveSenpiExecutable({ ...runtime, parentEnv: { SENPI_BIN: override } })
      expect(resolved).toBe(realpathSync.native(executable))
      if (resolved === null) throw new Error("relative SENPI_BIN did not resolve")
      expect(isAbsolute(resolved)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a relative PATH entry #when resolving #then the validated executable is returned as a canonical absolute path", () => {
    const root = mkdtempSync(join(tmpdir(), "senpi-relative-path-"))
    const executable = join(root, "senpi")
    writeFileSync(executable, "")
    try {
      const pathEntry = relative(process.cwd(), root)
      const resolved = resolveSenpiExecutable({ ...runtime, parentEnv: { PATH: pathEntry } })
      expect(resolved).toBe(realpathSync.native(executable))
      if (resolved === null) throw new Error("relative PATH entry did not resolve")
      expect(isAbsolute(resolved)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given no SENPI_BIN and an empty PATH #when resolving a node runtime #then no executable is found", () => {
    // when
    const resolved = resolveSenpiExecutable({ ...runtime, parentEnv: { PATH: "" } })
    // then
    expect(resolved).toBeNull()
  })

  test("#given a bun runtime whose sibling Senpi binary is absent #when resolving #then it falls through instead of returning a missing path", () => {
    const resolved = resolveSenpiExecutable({
      ...runtime,
      isBunBinary: true,
      execPath: "/opt/senpi/bin/bun",
      parentEnv: {},
    })
    expect(resolved).toBeNull()
  })

  test("#given a bun runtime with an existing sibling Senpi binary #when resolving #then that sibling is chosen", () => {
    const root = mkdtempSync(join(tmpdir(), "senpi-bun-sibling-"))
    const execPath = join(root, "bun")
    const sibling = join(root, "senpi")
    writeFileSync(sibling, "")
    try {
      expect(resolveSenpiExecutable({ ...runtime, isBunBinary: true, execPath, parentEnv: {} })).toBe(
        realpathSync.native(sibling),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a script-hosted test run #when the compiled-engine probe runs #then it reports false", () => {
    // bun test is a script host: no embedded files, so PATH/sibling resolution stays in force
    expect(detectCompiledEngine()).toBe(false)
  })

  test("#given a compiled engine with a senpi on PATH #when resolving #then the running executable wins over PATH", () => {
    // given: the omo binary embeds the engine; a different senpi install sits on PATH
    const root = mkdtempSync(join(tmpdir(), "senpi-compiled-engine-"))
    const execPath = join(root, "omo")
    const foreign = join(root, "path", "senpi")
    mkdirSync(dirname(foreign), { recursive: true })
    writeFileSync(execPath, "")
    writeFileSync(foreign, "")
    try {
      // when
      const resolved = resolveSenpiExecutable({
        ...runtime,
        isCompiledEngine: true,
        execPath,
        parentEnv: { PATH: dirname(foreign) },
      })

      // then
      expect(resolved).toBe(realpathSync.native(execPath))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  const installSenpiPackage = (version: string) => {
    const root = mkdtempSync(join(tmpdir(), "senpi-engine-parity-"))
    const pkgDir = join(root, "node_modules", "@code-yeongyu", "senpi")
    const cliPath = join(pkgDir, "dist", "cli.js")
    const binDir = join(root, "node_modules", ".bin")
    mkdirSync(join(pkgDir, "dist"), { recursive: true })
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@code-yeongyu/senpi", version }))
    writeFileSync(cliPath, "")
    symlinkSync(cliPath, join(binDir, "senpi"))
    return { root, binDir, cliPath }
  }

  test("#given a PATH senpi whose package version differs from the engine #when resolving #then it is rejected", () => {
    const install = installSenpiPackage("2026.8.27")
    const warnings: string[] = []
    try {
      const resolved = resolveSenpiExecutable({
        ...runtime,
        engineVersion: "2026.9.4",
        onWarning: (message) => warnings.push(message),
        parentEnv: { PATH: install.binDir },
      })
      expect(resolved).toBeNull()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("2026.8.27")
      expect(warnings[0]).toContain("2026.9.4")
    } finally {
      rmSync(install.root, { recursive: true, force: true })
    }
  })

  test("#given a PATH senpi whose package version matches the engine #when resolving #then that path is used", () => {
    const install = installSenpiPackage("2026.9.4")
    const warnings: string[] = []
    try {
      const resolved = resolveSenpiExecutable({
        ...runtime,
        engineVersion: "2026.9.4",
        onWarning: (message) => warnings.push(message),
        parentEnv: { PATH: install.binDir },
      })
      expect(resolved).toBe(realpathSync.native(install.cliPath))
      expect(warnings).toHaveLength(0)
    } finally {
      rmSync(install.root, { recursive: true, force: true })
    }
  })

  test("#given a PATH senpi with no package manifest #when resolving #then it is accepted", () => {
    const root = mkdtempSync(join(tmpdir(), "senpi-engine-parity-bare-"))
    const executable = join(root, "senpi")
    writeFileSync(executable, "")
    const warnings: string[] = []
    try {
      const resolved = resolveSenpiExecutable({
        ...runtime,
        engineVersion: "2026.9.4",
        onWarning: (message) => warnings.push(message),
        parentEnv: { PATH: root },
      })
      expect(resolved).toBe(realpathSync.native(executable))
      expect(warnings).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a stale PATH senpi then a matching one #when resolving #then the matching executable wins", () => {
    const stale = installSenpiPackage("2026.8.27")
    const matching = installSenpiPackage("2026.9.4")
    const warnings: string[] = []
    try {
      const resolved = resolveSenpiExecutable({
        ...runtime,
        engineVersion: "2026.9.4",
        onWarning: (message) => warnings.push(message),
        parentEnv: { PATH: [stale.binDir, matching.binDir].join(delimiter) },
      })
      expect(resolved).toBe(realpathSync.native(matching.cliPath))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("2026.8.27")
    } finally {
      rmSync(stale.root, { recursive: true, force: true })
      rmSync(matching.root, { recursive: true, force: true })
    }
  })

  test("#given SENPI_BIN pointing at a stale-version cli #when resolving #then the override is used verbatim", () => {
    const install = installSenpiPackage("2026.8.27")
    const warnings: string[] = []
    try {
      const resolved = resolveSenpiExecutable({
        ...runtime,
        engineVersion: "2026.9.4",
        onWarning: (message) => warnings.push(message),
        parentEnv: { SENPI_BIN: install.cliPath },
      })
      expect(resolved).toBe(realpathSync.native(install.cliPath))
      expect(warnings).toHaveLength(0)
    } finally {
      rmSync(install.root, { recursive: true, force: true })
    }
  })
})

describe("readEngineVersionFromResolvePaths", () => {
  test("#given a later path with the senpi manifest #when reading #then it returns that version", () => {
    const tmpA = mkdtempSync(join(tmpdir(), "senpi-engine-version-empty-"))
    const tmpB = mkdtempSync(join(tmpdir(), "senpi-engine-version-hit-"))
    mkdirSync(join(tmpB, "@code-yeongyu", "senpi"), { recursive: true })
    writeFileSync(
      join(tmpB, "@code-yeongyu", "senpi", "package.json"),
      JSON.stringify({ name: "@code-yeongyu/senpi", version: "1.2.3" }),
    )
    try {
      expect(readEngineVersionFromResolvePaths([tmpA, tmpB])).toBe("1.2.3")
    } finally {
      rmSync(tmpA, { recursive: true, force: true })
      rmSync(tmpB, { recursive: true, force: true })
    }
  })

  test("#given only a different-name manifest #when reading #then it returns undefined", () => {
    const tmp = mkdtempSync(join(tmpdir(), "senpi-engine-version-other-"))
    mkdirSync(join(tmp, "@code-yeongyu", "senpi"), { recursive: true })
    writeFileSync(
      join(tmp, "@code-yeongyu", "senpi", "package.json"),
      JSON.stringify({ name: "not-senpi", version: "9.9.9" }),
    )
    try {
      expect(readEngineVersionFromResolvePaths([tmp])).toBeUndefined()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("readRunningEngineVersion", () => {
  test("#given the installed engine manifest #when reading #then it matches the package version", () => {
    const require = createRequire(import.meta.url)
    let expected: string | undefined
    for (const dir of require.resolve.paths("@code-yeongyu/senpi") ?? []) {
      const manifest = join(dir, "@code-yeongyu", "senpi", "package.json")
      if (!existsSync(manifest)) continue
      const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown }
      if (typeof pkg.version === "string" && pkg.version.length > 0) {
        expected = pkg.version
        break
      }
    }
    expect(expected).toBeDefined()
    expect(readRunningEngineVersion()).toBe(expected)
  })
})

describe("buildChildArgs", () => {
  test("#given a spec with model and extensions #when building child args #then no-extensions then no-ask-user lead, each -e follows, then --model", () => {
    // when
    const spec = { ...baseSpec, model: "omo-mock/mock-1", extensions: ["/tmp/a.ts", "/tmp/b.ts"] }
    const args = buildChildArgs(spec)
    const catalogArgs = buildModelCatalogArgs(spec)
    // then
    expect(args).toEqual([
      "--no-extensions",
      "--no-ask-user",
      "--extension",
      "/tmp/a.ts",
      "--extension",
      "/tmp/b.ts",
      "--model",
      "omo-mock/mock-1",
    ])
    expect(extensionArgs(catalogArgs)).toEqual(extensionArgs(args))
  })

  test("#given a spec with neither model nor extensions #when building child args #then no-extensions then no-ask-user are present", () => {
    // when
    const args = buildChildArgs(baseSpec)
    // then
    expect(args).toEqual(["--no-extensions", "--no-ask-user"])
  })

  test("#given a spec with a valid variant #when building child args #then --thinking follows --model", () => {
    // when
    const args = buildChildArgs({ ...baseSpec, model: "omo-mock/mock-1", variant: "xhigh" })
    // then
    expect(args).toEqual(["--no-extensions", "--no-ask-user", "--model", "omo-mock/mock-1", "--thinking", "xhigh"])
  })

  test("#given a spec with high reasoning effort #when building child args #then it maps to senpi high", () => {
    // when
    const args = buildChildArgs({ ...baseSpec, model: "omo-mock/mock-1", variant: "high" })
    // then
    expect(args).toEqual(["--no-extensions", "--no-ask-user", "--model", "omo-mock/mock-1", "--thinking", "high"])
  })

  test("#given the omo.json reasoningEffort none as variant #when building child args #then it maps to senpi off", () => {
    // when
    const args = buildChildArgs({ ...baseSpec, variant: "none" })
    // then
    expect(args).toEqual(["--no-extensions", "--no-ask-user", "--thinking", "off"])
  })

  test("#given an unknown variant #when building child args #then no --thinking flag is emitted", () => {
    // when
    const args = buildChildArgs({ ...baseSpec, model: "omo-mock/mock-1", variant: "ultra" })
    // then
    expect(args).toEqual(["--no-extensions", "--no-ask-user", "--model", "omo-mock/mock-1"])
  })

  test("#given a DAG-owned spec with a launcher and provider #when building child and catalog args #then both use the same provider-only extensions", () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "senpi-dag-extension-parity-"))
    const taskId = "st_dag_extension_parity"
    const launcherExtension = join(root, "omo-launcher.js")
    const providerExtension = join(root, "provider.js")
    mkdirSync(join(root, "tasks"), { recursive: true })
    writeFileSync(join(root, "tasks", `${taskId}.json`), JSON.stringify({ owner: { kind: "dag" } }))
    const spec = {
      ...baseSpec,
      task_id: taskId,
      state_dir: join(root, "children", taskId),
      extensions: [launcherExtension, providerExtension],
    }

    try {
      // when
      const childExtensions = extensionArgs(buildChildArgs(spec))
      const catalogExtensions = extensionArgs(buildModelCatalogArgs(spec))

      // then
      expect(childExtensions).toEqual([providerExtension])
      expect(catalogExtensions).toEqual(childExtensions)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("buildRpcSpawn spawn strategy", () => {
  test("#given a Windows npm senpi installation #when building an RPC child #then Node launches the npm package CLI without shell forwarding", () => {
    // given
    const npmDir = mkdtempSync(join(tmpdir(), "senpi-npm-rpc-"))
    const shim = join(npmDir, "senpi.cmd")
    const pkg = join(npmDir, "node_modules", "@code-yeongyu", "senpi")
    const cli = join(pkg, "dist", "bundle", "cli.js")
    mkdirSync(dirname(cli), { recursive: true })
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@code-yeongyu/senpi", bin: { senpi: "dist/bundle/cli.js" } }),
    )
    writeFileSync(shim, "@echo off\n")
    writeFileSync(cli, "")

    try {
      // when
      const descriptor = buildRpcSpawn(
        { ...baseSpec, model: "omo-mock/mock-1" },
        {
          isBunBinary: false,
          execPath: "C:\\Program Files\\nodejs\\node.exe",
          platform: "win32",
          parentEnv: { PATH: npmDir },
          resolveRpcEntry: () => "/fallback/rpc-entry.js",
        },
      )

      // then
      expect(descriptor.command).toBe("C:\\Program Files\\nodejs\\node.exe")
      expect(descriptor.args).toEqual([
        realpathSync.native(cli),
        "--mode",
        "rpc",
        "--no-extensions",
        "--no-ask-user",
        "--model",
        "omo-mock/mock-1",
      ])
    } finally {
      rmSync(npmDir, { recursive: true, force: true })
    }
  })

  test("#given a project-local node_modules/.bin Senpi shim #when building an RPC child #then Node launches its package CLI without rpc-entry fallback", () => {
    const root = mkdtempSync(join(tmpdir(), "senpi-local-bin-rpc-"))
    const shimDir = join(root, "node_modules", ".bin")
    const shim = join(shimDir, "senpi.cmd")
    const pkg = join(root, "node_modules", "@code-yeongyu", "senpi")
    const cli = join(pkg, "dist", "bundle", "cli.js")
    mkdirSync(dirname(cli), { recursive: true })
    mkdirSync(shimDir, { recursive: true })
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@code-yeongyu/senpi", bin: { senpi: "dist/bundle/cli.js" } }),
    )
    writeFileSync(shim, "@echo off\n")
    writeFileSync(cli, "")
    try {
      const descriptor = buildRpcSpawn(
        { ...baseSpec, model: "omo-mock/mock-1" },
        {
          isBunBinary: false,
          execPath: "C:\\Program Files\\nodejs\\node.exe",
          platform: "win32",
          parentEnv: { PATH: shimDir },
          resolveRpcEntry: () => "/fallback/rpc-entry.js",
        },
      )

      expect(descriptor.command).toBe("C:\\Program Files\\nodejs\\node.exe")
      expect(descriptor.args[0]).toBe(realpathSync.native(cli))
      expect(descriptor.args).not.toContain("/fallback/rpc-entry.js")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a Windows npm shim whose senpi package declares a CLI it does not ship #when building an RPC child #then the spawn fails naming the missing entry", () => {
    // given: the package the shim belongs to is found, so falling through to another launch route
    // would start some other engine than the one the shim names.
    // The resolver reports the package by its real path, and Windows' tmpdir() can be an 8.3 short
    // name (RUNNER~1) for the same directory, so the expectation uses the real path too (#15532).
    const npmDir = realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-npm-missing-cli-")))
    const pkg = join(npmDir, "node_modules", "@code-yeongyu", "senpi")
    mkdirSync(pkg, { recursive: true })
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@code-yeongyu/senpi", bin: { senpi: "dist/bundle/cli.js" } }),
    )
    writeFileSync(join(npmDir, "senpi.cmd"), "@echo off\n")
    try {
      // when / then
      expect(() =>
        buildRpcSpawn(
          { ...baseSpec, model: "omo-mock/mock-1" },
          {
            isBunBinary: false,
            execPath: "C:\\Program Files\\nodejs\\node.exe",
            platform: "win32",
            parentEnv: { PATH: npmDir },
            resolveRpcEntry: () => "/fallback/rpc-entry.js",
          },
        ),
      ).toThrow(join(pkg, "dist", "bundle", "cli.js"))
    } finally {
      rmSync(npmDir, { recursive: true, force: true })
    }
  })

  test("#given a compiled engine on Windows whose binary has no .exe suffix #when building an RPC child #then it still launches itself", () => {
    // given: a compiled single-file executable may be named anything; on Windows the shim reader used
    // to claim any non-.exe candidate, discard the engine, and fall through to the rpc-entry guess.
    const root = mkdtempSync(join(tmpdir(), "senpi-compiled-engine-win-"))
    const execPath = join(root, "omo")
    writeFileSync(execPath, "")
    try {
      // when
      const descriptor = buildRpcSpawn(
        { ...baseSpec, model: "omo-mock/mock-1" },
        {
          isBunBinary: false,
          isCompiledEngine: true,
          execPath,
          platform: "win32",
          parentEnv: { PATH: "" },
          resolveRpcEntry: () => "/fallback/rpc-entry.js",
        },
      )

      // then
      expect(descriptor.command).toBe(realpathSync.native(execPath))
      expect(descriptor.args.slice(0, 3)).toEqual(["--mode", "rpc", "--no-extensions"])
      expect(descriptor.args).not.toContain("/fallback/rpc-entry.js")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a compiled engine with a senpi on PATH #when building an RPC child #then the child is the running executable in rpc mode", () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "senpi-compiled-engine-rpc-"))
    const execPath = join(root, "omo")
    const foreign = join(root, "path", "senpi")
    mkdirSync(dirname(foreign), { recursive: true })
    writeFileSync(execPath, "")
    writeFileSync(foreign, "")
    try {
      // when
      const descriptor = buildRpcSpawn(
        { ...baseSpec, model: "omo-mock/mock-1", extensions: ["/opt/omo-runtime/plugin"] },
        {
          isBunBinary: false,
          isCompiledEngine: true,
          execPath,
          platform: "linux",
          parentEnv: { PATH: dirname(foreign) },
          resolveRpcEntry: () => "/fallback/rpc-entry.js",
        },
      )

      // then: the compiled binary is its own engine, launched in rpc mode with the caller's extension
      // list; PATH and the rpc-entry fallback are never consulted. The full child argv belongs to the
      // buildChildArgs tests above.
      expect(descriptor.command).toBe(realpathSync.native(execPath))
      expect(descriptor.args.slice(0, 3)).toEqual(["--mode", "rpc", "--no-extensions"])
      expect(descriptor.args).toContain("/opt/omo-runtime/plugin")
      expect(descriptor.args).not.toContain("/fallback/rpc-entry.js")
      expect(descriptor.args).not.toContain(foreign)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a resolvable senpi executable #when building #then it spawns the EXECUTABLE in rpc mode (not the loader-hijacked rpc-entry)", () => {
    // when
    const descriptor = buildRpcSpawn(
      { ...baseSpec, model: "omo-mock/mock-1", extensions: ["/tmp/mock.ts"], rules: false },
      {
        isBunBinary: false,
        execPath: "/usr/bin/node",
        platform: "linux",
        parentEnv: {},
        ...withExecutable("/opt/homebrew/bin/senpi"),
      },
    )
    // then: the executable is the command; the resolved rpc-entry is NEVER on the argv
    expect(descriptor.command).toBe("/opt/homebrew/bin/senpi")
    expect(descriptor.args[0]).toBe("--mode")
    expect(descriptor.args[1]).toBe("rpc")
    expect(descriptor.args).toContain("--model")
    expect(descriptor.args).toContain("omo-mock/mock-1")
    expect(descriptor.args).toContain("--extension")
    expect(descriptor.args).toContain("/tmp/mock.ts")
    expect(descriptor.args).toContain("--pi-rules-disabled")
    expect(descriptor.args).toContain("--no-ask-user")
    expect(descriptor.args.indexOf("--no-ask-user")).toBe(descriptor.args.indexOf("--no-extensions") + 1)
    expect(descriptor.args.some((a) => a.includes("rpc-entry"))).toBe(false)
  })

  test("#given a bun runtime with a resolvable sibling executable #when building #then the sibling binary runs rpc mode with threaded args", () => {
    // when
    const descriptor = buildRpcSpawn(
      { ...baseSpec, model: "omo-mock/mock-1" },
      {
        isBunBinary: true,
        execPath: "/opt/senpi/bin/bun",
        platform: "linux",
        parentEnv: {},
        ...withExecutable(join("/opt/senpi/bin", "senpi")),
      },
    )
    // then
    expect(descriptor.command).toBe(join("/opt/senpi/bin", "senpi"))
    expect(descriptor.args).toEqual(["--mode", "rpc", "--no-extensions", "--no-ask-user", "--model", "omo-mock/mock-1"])
    expect(descriptor.cwd).toBe(baseSpec.cwd)
  })

  test("#given NO resolvable executable #when building #then it falls back to execPath + rpc-entry, still threading child args", () => {
    // when
    const descriptor = buildRpcSpawn(
      { ...baseSpec, model: "omo-mock/mock-1", extensions: ["/tmp/mock.ts"], rules: false },
      {
        isBunBinary: false,
        execPath: "/usr/bin/node",
        platform: "linux",
        parentEnv: {},
        resolveRpcEntry: () => "/pkg/@code-yeongyu/senpi/dist/rpc-entry.js",
        ...noExecutable,
      },
    )
    // then
    expect(descriptor.command).toBe("/usr/bin/node")
    expect(descriptor.args).toEqual([
      "/pkg/@code-yeongyu/senpi/dist/rpc-entry.js",
      "--no-extensions",
      "--no-ask-user",
      "--extension",
      "/tmp/mock.ts",
      "--model",
      "omo-mock/mock-1",
      "--pi-rules-disabled",
    ])
  })

  test("#given a parent env #when building #then the child gets an isolated session dir and inherits parent vars untouched", () => {
    // given
    const parentEnv = { PATH: "/usr/bin", HOME: "/Users/me", ANTHROPIC_API_KEY: "secret" }

    // when
    const descriptor = buildRpcSpawn(baseSpec, {
      isBunBinary: false,
      execPath: "/usr/bin/node",
      platform: "linux",
      parentEnv,
      resolveRpcEntry: () => "/rpc-entry.js",
      ...noExecutable,
    })

    // then
    const sessionDir = descriptor.env[SESSION_DIR_ENV]
    expect(sessionDir).toBeDefined()
    expect((sessionDir ?? "").startsWith(join(baseSpec.state_dir, "sessions", baseSpec.task_id))).toBe(true)
    expect((sessionDir ?? "").startsWith(join(homedir(), ".senpi"))).toBe(false)
    // parent env inherited, real agent dir left to resolve normally
    expect(descriptor.env.PATH).toBe("/usr/bin")
    expect(descriptor.env.ANTHROPIC_API_KEY).toBe("secret")
    expect(descriptor.env.SENPI_CODING_AGENT_DIR).toBeUndefined()
    // a fresh object, not a mutation of the caller's env
    expect(descriptor.env).not.toBe(parentEnv)
    expect(parentEnv).not.toHaveProperty(SESSION_DIR_ENV)
  })

  test("#given a generic child spawned by a member #when building #then member identity and extension do not leak", () => {
    // given
    const memberExtension = "/tmp/omo-member.js"
    const providerExtension = "/tmp/provider.js"

    // when
    const descriptor = buildRpcSpawn(
      { ...baseSpec, extensions: [memberExtension, providerExtension] },
      {
        isBunBinary: false,
        execPath: "/usr/bin/node",
        platform: "linux",
        parentEnv: {
          PATH: "/usr/bin",
          SENPI_TASK_MEMBER: "11111111-1111-4111-8111-111111111111::alice",
          SENPI_TASK_MEMBER_TASK_ID: "st_00000001",
          SENPI_TASK_TEAM_CONFIG: '{"members":["alice"]}',
        },
        resolveRpcEntry: () => "/rpc-entry.js",
        ...noExecutable,
      },
    )

    // then
    expect(descriptor.env.SENPI_TASK_MEMBER).toBeUndefined()
    expect(descriptor.env.SENPI_TASK_MEMBER_TASK_ID).toBeUndefined()
    expect(descriptor.env.SENPI_TASK_TEAM_CONFIG).toBeUndefined()
    expect(descriptor.args).not.toContain(memberExtension)
    expect(descriptor.args).toContain(providerExtension)
  })

  test("#given member extension env w2mem #when building #then identity config and task id reach the child without overriding isolation", () => {
    // given
    const memberEnv = {
      SENPI_TASK_MEMBER: "11111111-1111-4111-8111-111111111111::alice",
      SENPI_TASK_MEMBER_TASK_ID: "st_00000001",
      SENPI_TASK_TEAM_CONFIG: '{"members":["alice"]}',
      SENPI_CODING_AGENT_SESSION_DIR: "/untrusted/override",
    }

    // when
    const descriptor = buildRpcSpawn(
      { ...baseSpec, extensions: ["/tmp/omo-member.js"], memberEnv },
      {
        isBunBinary: false,
        execPath: "/usr/bin/node",
        platform: "linux",
        parentEnv: { PATH: "/usr/bin" },
        resolveRpcEntry: () => "/rpc-entry.js",
        ...noExecutable,
      },
    )

    // then
    expect(descriptor.env.SENPI_TASK_MEMBER).toBe(memberEnv.SENPI_TASK_MEMBER)
    expect(descriptor.env.SENPI_TASK_MEMBER_TASK_ID).toBe(memberEnv.SENPI_TASK_MEMBER_TASK_ID)
    expect(descriptor.env.SENPI_TASK_TEAM_CONFIG).toBe(memberEnv.SENPI_TASK_TEAM_CONFIG)
    expect(descriptor.env.SENPI_CODING_AGENT_SESSION_DIR).toBe(
      resolveChildSessionDir(baseSpec.state_dir, baseSpec.task_id),
    )
    expect(descriptor.args).toContain("/tmp/omo-member.js")
  })
})
