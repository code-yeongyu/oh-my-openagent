import { afterEach, describe, expect, test } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { Socket } from "node:net"
import { fileURLToPath } from "node:url"
import { FAKE_ENGINE_MODULE } from "./fake-engine.fixture"

const SOURCE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const roots: string[] = []

type Fixture = {
  root: string
  packageRoot: string
  launcher: string
  captureFile: string
  shimPath?: string
}

type InstallLayout = "bun" | "bun-legacy" | "bun-posix-special" | "npm" | "unknown"

function writeFile(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, mode === undefined ? undefined : { mode })
}

/**
 * Windows hands back the 8.3 short form (RUNNER~1) for a temp directory, and realpathSync does not
 * expand it, while the launcher reports the long form it derives from its own module URL. Resolving
 * through a file URL yields the same long spelling both sides use.
 */
function expandShortPath(path: string): string {
  if (process.platform !== "win32") return path
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

function createFixture(
  options: { hoisted?: boolean; scopedEngine?: boolean; shim?: boolean; installLayout?: InstallLayout } = {},
): Fixture {
  // Windows hands back the 8.3 short form (RUNNER~1) here while the launcher reports the long path, so
  // the fixture root is canonicalized once and every derived path inherits the same spelling.
  const root = expandShortPath(realpathSync(mkdtempSync(join(tmpdir(), "omo-launcher-"))))
  roots.push(root)
  const packagePath =
    options.installLayout === "bun-legacy"
      ? join(root, "home", "node_modules", "omo-ai")
      : options.installLayout?.startsWith("bun")
        ? join(
            root,
            options.installLayout === "bun-posix-special" ? "custom $HOME's bun" : "custom-bun",
            "install",
            "global",
            "node_modules",
            "omo-ai",
          )
        : options.installLayout === "npm"
          ? join(root, "prefix", "lib", "node_modules", "omo-ai")
          : options.hoisted
            ? join(root, "node_modules", "omo-ai")
            : join(root, "app")
  mkdirSync(packagePath, { recursive: true })
  const packageRoot = expandShortPath(realpathSync(packagePath))
  cpSync(join(SOURCE_ROOT, "bin"), join(packageRoot, "bin"), { recursive: true })
  writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "omo-ai",
      version: "1.2.3-test.0",
      type: "module",
      dependencies: { "@code-yeongyu/senpi": "2026.8.9" },
    }),
  )
  if (options.installLayout === "npm") {
    writeFile(join(root, "prefix", "lib", "node_modules", ".package-lock.json"), "{}\n")
  }

  const modulesRoot = options.hoisted ? join(root, "node_modules") : join(packageRoot, "node_modules")
  const senpiRoot = options.scopedEngine
    ? join(packageRoot, "node_modules", "@code-yeongyu", "senpi")
    : join(modulesRoot, "@code-yeongyu", "senpi")
  if (options.scopedEngine) writeFile(join(senpiRoot, "node_modules", ".bin", "dummy"), "decoy\n", 0o755)
  writeFile(
    join(senpiRoot, "package.json"),
    JSON.stringify({
      name: "@code-yeongyu/senpi",
      version: "2026.8.9",
      type: "module",
      exports: { ".": "./dist/index.js", "./runtime-manifest.json": "./dist/bundle/runtime-manifest.json" },
    }),
  )
  writeFile(join(senpiRoot, "dist", "index.js"), FAKE_ENGINE_MODULE)
  writeFile(
    join(senpiRoot, "dist", "bundle", "cli.js"),
    `
import { writeFileSync } from "node:fs"
writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv: process.argv.slice(2), env: process.env }))
if (process.env.FAKE_STDOUT) console.log(process.env.FAKE_STDOUT)
if (process.env.FAKE_SIGNAL) process.kill(process.pid, process.env.FAKE_SIGNAL)
process.exit(Number(process.env.FAKE_EXIT ?? 0))
`,
  )
  writeFile(join(senpiRoot, "dist", "bundle", "runtime-manifest.json"), "{}\n")

  let shimPath: string | undefined
  if (options.shim !== false) {
    const shimRoot = options.scopedEngine ? join(packageRoot, "node_modules") : modulesRoot
    shimPath = join(shimRoot, ".bin", process.platform === "win32" ? "senpi.cmd" : "senpi")
    writeFile(shimPath, "fixture shim\n", 0o755)
    shimPath = expandShortPath(realpathSync(shimPath))
  }
  const toolkitRuntime = join(packageRoot, "plugin", "runtime", "agent-toolkit")
  writeFile(
    join(toolkitRuntime, "cli.js"),
    `
import { writeFileSync } from "node:fs"
writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv: process.argv.slice(2), target: "agent-toolkit" }))
process.exit(Number(process.env.FAKE_EXIT ?? 0))
`,
  )
  writeFile(
    join(toolkitRuntime, "ulw-loop", "cli.js"),
    `
import { writeFileSync } from "node:fs"
writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv: process.argv.slice(2), target: "ulw-loop" }))
process.exit(Number(process.env.FAKE_EXIT ?? 0))
`,
  )
  const captureFile = join(root, "capture.json")
  return { root, packageRoot, launcher: join(packageRoot, "bin", "omo.js"), captureFile, shimPath }
}

function instrumentCommandOnlyModules(fixture: Fixture, evaluationFile: string): void {
  for (const module of [
    "model-chains.js",
    "daemon.js",
    "thread.js",
    "doctor.js",
    "host-status.js",
    "engine-host-call.js",
    "self-update.js",
  ]) {
    const path = join(fixture.packageRoot, "bin", "lib", module)
    const source = readFileSync(path, "utf8")
    writeFileSync(
      path,
      `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(evaluationFile)}, ${JSON.stringify(`${module}\n`)})\n${source}`,
    )
  }
}

function run(fixture: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) {
  // A developer machine exports the agent directory for its own install; inheriting it would let
  // the override path answer assertions that are about the unconfigured default.
  const inherited: NodeJS.ProcessEnv = { ...process.env, PATH: "/usr/bin:/bin", CAPTURE_FILE: fixture.captureFile }
  delete inherited.OMO_CODING_AGENT_DIR
  delete inherited.SENPI_CODING_AGENT_DIR
  delete inherited.PI_CODING_AGENT_DIR
  return spawnSync(process.execPath, [fixture.launcher, ...args], {
    encoding: "utf8",
    env: { ...inherited, ...env },
  })
}

function capture(fixture: Fixture): { argv: string[]; env: NodeJS.ProcessEnv; target?: string } {
  return JSON.parse(readFileSync(fixture.captureFile, "utf8"))
}

/**
 * Resolves a real interpreter for the runtime under test. `bun test` runs on bun and node ships as
 * a sibling of it (and vice versa), but neither is guaranteed, so a missing interpreter skips its
 * case rather than failing on the host's toolchain.
 */
function runtimeInterpreter(runtime: "node" | "bun"): string | undefined {
  const current = runtime === "bun" ? Boolean(process.versions.bun) : !process.versions.bun
  if (current) return process.execPath
  const name = process.platform === "win32" ? `${runtime}.exe` : runtime
  const sibling = join(dirname(process.execPath), name)
  if (existsSync(sibling)) return sibling
  const located = spawnSync(process.platform === "win32" ? "where" : "which", [runtime], { encoding: "utf8" })
  const resolved = located.status === 0 ? located.stdout.split(/\r?\n/)[0]?.trim() : undefined
  return resolved ? resolved : undefined
}

// The fixture is on 1.2.3-test.0 (beta channel); the stubbed registry publishes 1.2.3-test.1 on beta.
const PUBLISHED_BETA = "1.2.3-test.1"
const BUN_UPDATE_HINT = `omo is updated via bun: bun add -g --trust omo-ai@${PUBLISHED_BETA}`
const NPM_UPDATE_HINT = `omo is updated via npm: npm i -g omo-ai@${PUBLISHED_BETA}`

/** Answers the dist-tags lookup from FAKE_DIST_TAGS (JSON), or as an unreachable registry when it is unset. */
function stubRegistry(fixture: Fixture): void {
  writeFile(
    join(fixture.packageRoot, "bin", "lib", "npm-dist-tags.js"),
    `
export function fetchNpmDistTagsSync() {
  return process.env.FAKE_DIST_TAGS ? JSON.parse(process.env.FAKE_DIST_TAGS) : null
}
`,
  )
}

const REGISTRY_ENV = { FAKE_DIST_TAGS: JSON.stringify({ latest: "1.2.2", beta: PUBLISHED_BETA }) }

/** The fake manager moves the fixture's installed version to FAKE_INSTALLS when it is set. */
function stubPackageManagerSpawn(fixture: Fixture): void {
  writeFile(
    join(fixture.packageRoot, "bin", "lib", "child-process.js"),
    `
import { readFileSync, writeFileSync } from "node:fs"
export function propagateResult() {}
export async function spawnNode() {}
export async function runChild(command, args, options = {}) {
  writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ command, args, env: options.env ?? {} }))
  if (process.env.FAKE_SPAWN_ERROR) throw new Error(process.env.FAKE_SPAWN_ERROR)
  if (process.env.FAKE_INSTALLS) {
    const manifestPath = new URL("../../package.json", import.meta.url)
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: process.env.FAKE_INSTALLS }))
  }
  return { status: Number(process.env.FAKE_EXIT ?? 0), signal: null }
}
`,
  )
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("omo launcher", () => {
  describe("POSIX execve handoff", () => {
    test("passes argv[0], the engine arguments and environment without spawning a child", () => {
      // given: a subprocess-local spy cannot replace the test runner itself.
      const fixture = createFixture()
      const probe = join(fixture.packageRoot, "probe.mjs")
      const execCapture = join(fixture.root, "exec.json")
      writeFile(
        probe,
        `
import { writeFileSync } from "node:fs"
import { runLauncher } from "./bin/lib/launcher.js"
Object.defineProperty(process, "platform", { value: "linux" })
process.execve = (file, argv, env) => {
  writeFileSync(process.env.EXEC_CAPTURE, JSON.stringify({ file, argv, env }))
}
await runLauncher(["say", "hi", "-e", "/user/plugin"])
`,
      )
      // when
      const result = spawnSync(process.execPath, [probe], {
        encoding: "utf8",
        env: {
          ...process.env,
          EXEC_CAPTURE: execCapture,
          CAPTURE_FILE: fixture.captureFile,
          OMO_CODING_AGENT_DIR: join(fixture.root, "agent"),
        },
      })
      // then: the fake engine writes captureFile only if the spawn path ran.
      expect(result.status).toBe(0)
      expect(existsSync(execCapture)).toBe(true)
      expect(existsSync(fixture.captureFile)).toBe(false)
      const handed = JSON.parse(readFileSync(execCapture, "utf8"))
      expect(handed.file).toBe(process.execPath)
      const own = join(fixture.packageRoot, "bin", "lib", "own-runtime")
      expect(handed.argv).toEqual([
        process.execPath,
        `--config=${own}.toml`,
        "--no-env-file",
        `--tsconfig-override=${own}.json`,
        join(fixture.packageRoot, "node_modules", "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"),
        "--extension",
        join(fixture.packageRoot, "plugin"),
        "say",
        "hi",
        "-e",
        "/user/plugin",
      ])
      expect(handed.env.OMO_CODING_AGENT_DIR).toBe(join(fixture.root, "agent"))
      expect(handed.env.SENPI_CODING_AGENT_DIR).toBe(join(fixture.root, "agent"))
      expect(handed.env.OMO_NATIVE).toBe("1")
      expect(handed.env.CAPTURE_FILE).toBe(fixture.captureFile)
      expect(result.stderr).not.toContain("ExperimentalWarning")
    })

    test.skipIf(process.platform === "win32" || !runtimeInterpreter("node"))(
      "hands a private descriptor and its table to the engine through an explicit child, since execve drops it (senpi#4749)",
      async () => {
        // given: a launcher-created duplex on fd 5, named by the private descriptor table
        const fixture = createFixture()
        writeFile(
          join(fixture.packageRoot, "node_modules", "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"),
          `
import { writeFileSync } from "node:fs"
let wrote = false
try { writeFileSync(5, "engine:ok"); wrote = true } catch {}
writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ pid: process.pid, table: process.env.SENPI_PRIVATE_FDS ?? null, wrote }))
`,
        )
        const node = runtimeInterpreter("node") ?? "node"
        // `host ensure` is the launch a desktop launcher makes. `spare` names a descriptor it never passed.
        const child = spawn(node, [fixture.launcher, "host", "ensure"], {
          env: {
            ...process.env,
            PATH: `${dirname(node)}:/usr/bin:/bin`,
            OMO_RUNTIME: "node",
            CAPTURE_FILE: fixture.captureFile,
            OMO_CODING_AGENT_DIR: join(fixture.root, "agent"),
            SENPI_PRIVATE_FDS: '{"memory-sync":5,"spare":9}',
          },
          stdio: ["ignore", "ignore", "pipe", "ignore", "ignore", "pipe"],
        })
        const stdio: readonly unknown[] = child.stdio
        const channel = stdio[5]
        if (!(channel instanceof Socket)) throw new Error("no private channel")
        let stderr = ""
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString()
        })
        const reply = once(channel, "data", { signal: AbortSignal.timeout(30_000) })
        // when: the launcher hands off to the engine
        const [code] = await once(child, "exit", { signal: AbortSignal.timeout(30_000) })
        const received = String((await reply)[0])
        channel.destroy()
        // then: the engine runs as the launcher's child (execve would close fd 5), holds the descriptor,
        // and still sees the unpassed name declared as null rather than losing it
        expect(code, stderr).toBe(0)
        const handed = JSON.parse(readFileSync(fixture.captureFile, "utf8"))
        expect(handed).toMatchObject({ table: '{"memory-sync":5,"spare":null}', wrote: true })
        expect(handed.pid).not.toBe(child.pid)
        expect(received).toBe("engine:ok")
      },
      60_000,
    )

    for (const mode of ["throw", "absent", "win32"] as const) {
      test(`preserves the child exit code and environment when execve is ${mode}`, () => {
        // given
        const fixture = createFixture()
        const probe = join(fixture.packageRoot, "probe.mjs")
        writeFile(
          probe,
          `
import { runLauncher } from "./bin/lib/launcher.js"
${mode === "win32" ? 'Object.defineProperty(process, "platform", { value: "win32" })' : ""}
process.execve = ${mode === "absent" ? "undefined" : '() => { throw new Error("injected execve unavailable") }'}
await runLauncher(["say", "hi"])
`,
        )
        // when
        const result = spawnSync(process.execPath, [probe], {
          encoding: "utf8",
          env: {
            ...process.env,
            CAPTURE_FILE: fixture.captureFile,
            FAKE_EXIT: "37",
            OMO_CODING_AGENT_DIR: join(fixture.root, "agent"),
          },
        })
        // then
        expect(result.status).toBe(37)
        expect(capture(fixture).argv).toEqual(["--extension", join(fixture.packageRoot, "plugin"), "say", "hi"])
        expect(capture(fixture).env.OMO_CODING_AGENT_DIR).toBe(join(fixture.root, "agent"))
        expect(result.stderr).not.toContain("ExperimentalWarning")
      })
    }
  })

  describe("the shell for Windows", () => {
    function launch(source: string, env: Record<string, string>) {
      const fixture = createFixture()
      const probe = join(fixture.packageRoot, "probe.mjs")
      writeFile(
        probe,
        `import { runLauncher } from "./bin/lib/launcher.js"\n${source}\nawait runLauncher(["say", "hi"])\n`,
      )
      // Windows sets ProgramFiles in every new process from ProgramW6432, whatever its parent passed: that one goes too.
      const own = /^(ProgramW6432|ProgramFiles|ProgramFiles\(x86\)|SENPI_WINDOWS_SHELL|SENPI_GIT_BASH_PATH)$/i
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !own.test(name)))
      const result = spawnSync(process.execPath, [probe], {
        encoding: "utf8",
        cwd: fixture.root,
        env: {
          ...inherited,
          CAPTURE_FILE: fixture.captureFile,
          OMO_CODING_AGENT_DIR: join(fixture.root, "agent"),
          ProgramFiles: join(fixture.root, "programs"),
          "ProgramFiles(x86)": join(fixture.root, "programs"),
          ...env,
        },
      })
      return { fixture, result }
    }

    test("#given Windows without Git for Windows #when omo starts the engine #then it hands down the shell omo ships", () => {
      const { fixture, result } = launch('Object.defineProperty(process, "platform", { value: "win32" })', {
        FAKE_SHELL: "found",
      })
      expect(result.status, result.stderr).toBe(0)
      expect(capture(fixture).env.SENPI_WINDOWS_SHELL).toBe("bundled")
    })

    test.skipIf(process.platform === "win32")(
      "#given a folder that was deleted meanwhile #when omo starts there on another system #then the engine starts",
      () => {
        const { fixture, result } = launch(
          'import { mkdirSync, rmdirSync } from "node:fs"\nmkdirSync("gone")\nprocess.chdir("gone")\nrmdirSync("../gone")',
          { FAKE_SHELL: "found" },
        )
        expect(result.status, result.stderr).toBe(0)
        expect(capture(fixture).env.SENPI_WINDOWS_SHELL).toBeUndefined()
      },
    )
  })

  describe("#given a fake senpi package", () => {
    describe("#when the default command is launched", () => {
      test("#then interactive dispatch does not evaluate command-only modules", () => {
        // given: command modules record evaluation without changing their exports
        const fixture = createFixture()
        const evaluationFile = join(fixture.root, "evaluated.log")
        instrumentCommandOnlyModules(fixture, evaluationFile)

        // when: the ordinary user-facing launch dispatches to the engine
        const result = run(fixture, ["say", "hi"], { EVAL_FILE: evaluationFile })

        // then: only the interactive launch path is evaluated before the engine handoff
        expect(result.status).toBe(0)
        expect(existsSync(evaluationFile) ? readFileSync(evaluationFile, "utf8") : "").toBe("")
      })

      test("#then a one-shot engine command does not evaluate command-only modules", () => {
        // given: command modules record evaluation without changing their exports
        const fixture = createFixture()
        const evaluationFile = join(fixture.root, "evaluated.log")
        instrumentCommandOnlyModules(fixture, evaluationFile)

        // when: a one-shot engine command goes straight to the engine
        const result = run(fixture, ["list"], { EVAL_FILE: evaluationFile })

        // then: dispatch loads no command-only handler module on the engine path
        expect(result.status).toBe(0)
        expect(existsSync(evaluationFile) ? readFileSync(evaluationFile, "utf8") : "").toBe("")
      })

      test("#then the packaged extension precedes user extension arguments", () => {
        const fixture = createFixture()
        const result = run(fixture, ["say", "hi", "-e", "/user/plugin"])
        expect(result.status).toBe(0)
        expect(capture(fixture).argv).toEqual([
          "--extension",
          join(fixture.packageRoot, "plugin"),
          "say",
          "hi",
          "-e",
          "/user/plugin",
        ])
      })

      test("#then launcher environment points to existing hoisted shims", () => {
        const fixture = createFixture({ hoisted: true })
        const home = join(fixture.root, "home")
        mkdirSync(join(fixture.packageRoot, "node_modules"), { recursive: true })
        const result = run(fixture, ["say", "hi"], { HOME: home, OMO_BIN: "/must/not/leak" })
        const environment = capture(fixture).env
        expect(result.status).toBe(0)
        expect(environment.SENPI_BIN).toBe(fixture.shimPath)
        expect(existsSync(environment.SENPI_BIN ?? "")).toBe(true)
        const path = Object.entries(environment).find(([key]) => key.toLowerCase() === "path")?.[1]
        const binDir = path?.split(process.platform === "win32" ? ";" : ":")[0]
        expect(binDir).toBeDefined()
        expect(realpathSync.native(binDir ?? "")).toBe(realpathSync.native(dirname(fixture.shimPath ?? "")))
        expect(existsSync(binDir ?? "")).toBe(true)
        // The Native payload no longer ships a toolkit CLI, so the launcher must not point the env
        // at its own package; an unrelated inherited value from the parent process may still ride along.
        expect(environment.OMO_AGENT_TOOLKIT_BIN ?? "").not.toContain(fixture.packageRoot)
        expect(environment.OMO_CODING_AGENT_DIR).toBe(join(home, ".omo", "agent"))
        expect(environment.SENPI_CODING_AGENT_DIR).toBe(join(home, ".omo", "agent"))
        // An inherited value must never survive; it is replaced by this launcher's own entry so
        // anything resolving the product by name re-enters here instead of the bare engine.
        // Windows reports this path in its long form while the fixture root may be the 8.3 short
        // form, so the contract is asserted by target rather than by exact spelling.
        expect(existsSync(environment.OMO_BIN ?? "")).toBe(true)
        expect((environment.OMO_BIN ?? "").replace(/\\/g, "/")).toMatch(/\/bin\/omo\.js$/)
        expect(environment.OMO_BIN).not.toBe(environment.SENPI_BIN)
      })

      test("#then scoped engine packages resolve the hoisted senpi shim", () => {
        const fixture = createFixture({ scopedEngine: true })
        const result = run(fixture, ["say", "hi"])
        expect(result.status).toBe(0)
        expect(capture(fixture).env.SENPI_BIN).toBe(fixture.shimPath)
        expect(existsSync(capture(fixture).env.SENPI_BIN ?? "")).toBe(true)
      })

      test("#then SENPI_BIN stays absent when no shim exists", () => {
        const fixture = createFixture({ shim: false })
        const result = run(fixture, ["say", "hi"], { SENPI_BIN: "/stale/senpi" })
        expect(result.status).toBe(0)
        expect(capture(fixture).env.SENPI_BIN).toBeUndefined()
      })

      test("#then inherited package dirs cannot redirect the engine while PI_PACKAGE_DIR remains explicit", () => {
        const fixture = createFixture({ installLayout: "npm" })
        const override = join(fixture.root, "deliberate-package")
        const result = run(fixture, ["say", "hi"], {
          OMO_PACKAGE_DIR: join(fixture.root, "foreign-omo"),
          SENPI_PACKAGE_DIR: join(fixture.root, "foreign-senpi"),
          PI_PACKAGE_DIR: override,
        })
        expect(result.status).toBe(0)
        const environment = capture(fixture).env
        expect(environment.OMO_PACKAGE_DIR).toBeUndefined()
        expect(environment.SENPI_PACKAGE_DIR).toBeUndefined()
        expect(environment.PI_PACKAGE_DIR).toBe(override)
      })

      test("#then a package dir that names the launched engine is still forwarded, including through a link", () => {
        const fixture = createFixture({ installLayout: "npm" })
        const engineRoot = join(fixture.packageRoot, "node_modules", "@code-yeongyu", "senpi")
        const alias = join(fixture.root, "engine-alias")
        symlinkSync(engineRoot, alias, process.platform === "win32" ? "junction" : "dir")
        const result = run(fixture, ["say", "hi"], {
          OMO_PACKAGE_DIR: alias,
          SENPI_PACKAGE_DIR: fixture.packageRoot,
        })
        expect(result.status).toBe(0)
        const environment = capture(fixture).env
        expect(environment.OMO_PACKAGE_DIR).toBe(alias)
        expect(environment.SENPI_PACKAGE_DIR).toBe(fixture.packageRoot)
      })
    })

    describe("#when the product identity is handed to the engine", () => {
      test("#then the brand profile names the product, its home and its update channel", () => {
        const fixture = createFixture()
        const result = run(fixture, ["say", "hi"])
        expect(result.status).toBe(0)

        const brand = JSON.parse(capture(fixture).env.SENPI_BRAND ?? "{}")
        expect(brand.name).toBe("OmO")
        expect(brand.command).toBe("omo")
        expect(brand.configDir).toBe(".omo")
        expect(brand.flatLayout).toBe(false)
        expect(brand.envPrefix).toBe("OMO")
        expect(brand.userAgent).toBe("omo")
        expect(brand.originator).toBe("omo")
        expect(brand.displayVersion).toBe("1.2.3-test.0")
        expect(brand.update).toEqual({
          packageName: "omo-ai",
          distTag: "beta",
          command: "npm i -g omo-ai@beta",
          changelogUrl: "https://github.com/code-yeongyu/oh-my-openagent/releases",
        })
        expect(capture(fixture).env.OMO_REINSTALL_COMMAND).toBe(brand.update.command)
        // The provider sign-in result page shows this mark (senpi#4432).
        // Compared over LF: a Windows checkout may hand the asset back with CRLF.
        const icon = readFileSync(
          join(SOURCE_ROOT, "..", "..", ".github", "assets", "omo-icon-light.svg"),
          "utf8",
        ).replaceAll("\r\n", "\n")
        expect(typeof brand.logo).toBe("string")
        expect(brand.logo.startsWith("data:image/svg+xml;base64,")).toBe(true)
        expect(Buffer.from(brand.logo.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8")).toBe(icon)
      })

      test("#then Google per-user quota requests carry omo/<version> while the provider stays off (#16504)", () => {
        const fixture = createFixture()
        expect(run(fixture, ["say", "hi"]).status).toBe(0)
        const { env } = capture(fixture)
        expect(env.OMO_GOOGLE_PER_USER_QUOTA_USER_AGENT).toBe("omo/1.2.3-test.0")
        expect(env.OMO_GOOGLE_PER_USER_QUOTA).toBeUndefined()
      })

      test("#then the brand names exactly the plugin the launcher prepends (#14465)", () => {
        const fixture = createFixture()
        expect(run(fixture, ["say", "hi"]).status).toBe(0)
        const { argv, env } = capture(fixture)
        expect(argv[0]).toBe("--extension")
        expect(JSON.parse(env.SENPI_BRAND ?? "{}").extensions).toEqual([argv[1]])
      })

      // The launcher may re-exec itself under bun; whichever runtime wins, the engine must be told
      // about it so it never flips back and spawns a second interpreter of its own. Both spellings
      // are driven through a real interpreter, because the value has to track the process that
      // actually runs the launcher rather than a constant either side could drift away from.
      for (const runtime of ["node", "bun"] as const) {
        const interpreter = runtimeInterpreter(runtime)
        // Skipping is visible in the report; silently passing on a host without the interpreter
        // would let the contract rot unnoticed.
        test.skipIf(!interpreter)(
          `#then a launcher running on ${runtime} tells the engine SENPI_RUNTIME=${runtime}`,
          () => {
            const fixture = createFixture()
            // OMO_RUNTIME pins the decision, so this asserts the reported value and never depends on
            // whether the host happens to have omo installed in a bun global tree.
            const result = spawnSync(interpreter ?? process.execPath, [fixture.launcher, "say", "hi"], {
              encoding: "utf8",
              env: {
                ...process.env,
                CAPTURE_FILE: fixture.captureFile,
                OMO_RUNTIME: runtime,
              },
            })
            expect(result.status).toBe(0)
            expect(capture(fixture).env.SENPI_RUNTIME).toBe(runtime)
            expect(result.stderr).not.toContain("ExperimentalWarning")
          },
        )
      }

      test("#then OMO_BIN names this launcher, so the product never resolves to the bare engine", () => {
        const fixture = createFixture({ hoisted: true })
        mkdirSync(join(fixture.packageRoot, "node_modules"), { recursive: true })
        const result = run(fixture, ["say", "hi"])
        expect(result.status).toBe(0)
        const omoBin = capture(fixture).env.OMO_BIN ?? ""
        expect(existsSync(omoBin)).toBe(true)
        expect(omoBin.replace(/\\/g, "/")).toMatch(/\/bin\/omo\.js$/)
      })
    })

    describe("#when the version is requested on its own", () => {
      test("#then the product version is reported with its engine version, without spawning senpi", () => {
        const fixture = createFixture()
        const result = run(fixture, ["--version"])
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe("omo 1.2.3-test.0 (engine: senpi 2026.8.9)")
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then a compound invocation still reaches senpi", () => {
        const fixture = createFixture()
        const result = run(fixture, ["--version", "--print"])
        expect(result.status).toBe(0)
        expect(capture(fixture).argv).toContain("--version")
      })
    })

    describe("#when a self-update is requested", () => {
      for (const args of [
        ["update", "--self", "--dry-run"],
        ["update", "self", "--dry-run"],
        ["update", "senpi", "--print"],
      ]) {
        test(`#then ${args.join(" ")} prints the product's own update command without spawning senpi`, () => {
          const fixture = createFixture()
          stubRegistry(fixture)
          const result = run(fixture, args, REGISTRY_ENV)
          expect(result.status).toBe(0)
          expect(result.stdout).toContain(`npm i -g omo-ai@${PUBLISHED_BETA}`)
          expect(existsSync(fixture.captureFile)).toBe(false)
        })
      }

      test("#then updating extensions still passes through to senpi", () => {
        const fixture = createFixture()
        const result = run(fixture, ["update", "--extensions"])
        expect(result.status).toBe(0)
        expect(capture(fixture).argv).toEqual(["update", "--extensions"])
      })
    })

    describe("#when an early senpi command is launched", () => {
      for (const [label, args] of [
        ["install", ["install", "source"]],
        ["remove", ["remove", "source"]],
        ["list", ["list"]],
        ["config", ["config"]],
        ["auth", ["auth", "login"]],
        ["update with flags", ["update", "--extensions"]],
        ["update with a source", ["update", "source"]],
      ] as const) {
        test(`#then ${label} passes through without an extension argument`, () => {
          const fixture = createFixture()
          const result = run(fixture, [...args])
          const captured = capture(fixture)
          expect(result.status).toBe(0)
          expect(captured.argv).toEqual([...args])
          expect(captured.argv).not.toContain("--extension")
          expect(existsSync(captured.env.SENPI_BIN ?? "")).toBe(true)
          expect(captured.env.OMO_AGENT_TOOLKIT_BIN ?? "").not.toContain(fixture.packageRoot)
          expect((captured.env.OMO_BIN ?? "").replace(/\\/g, "/")).toMatch(/\/bin\/omo\.js$/)
        })
      }
    })

    describe("#when the retired app-server command is invoked", () => {
      for (const args of [
        ["app-server", "--listen", "stdio://"],
        ["app-server", "daemon", "start"],
        ["app-server", "--no-extensions"],
      ]) {
        test(`#then ${args.join(" ")} is refused before reaching the engine (#10033)`, () => {
          const fixture = createFixture()
          const result = run(fixture, args)
          expect(result.status).toBe(2)
          expect(result.stderr.trim().length).toBeGreaterThan(0)
          expect(existsSync(fixture.captureFile)).toBe(false)
        })
      }
    })

    describe("#when the words for signing in are typed on their own", () => {
      for (const args of [["signin"], ["sign-in"], ["sign", "in"], ["sign in"], ["sign", "in", "--no-browser"]]) {
        test(`#then ${JSON.stringify(args)} names omo login and never reaches the engine (#17659)`, () => {
          const fixture = createFixture()
          const result = run(fixture, args)
          expect(result.status).toBe(2)
          expect(result.stderr).toContain("omo login")
          expect(existsSync(fixture.captureFile)).toBe(false)
        })
      }

      for (const args of [
        ["sign", "in", "to", "staging"],
        ["signin", "page", "is", "blank"],
        ["-p", "sign in"],
      ]) {
        test(`#then ${JSON.stringify(args)} is still a prompt (#17659)`, () => {
          const fixture = createFixture()
          const result = run(fixture, args)
          expect(result.status).toBe(0)
          expect(capture(fixture).argv.slice(-args.length)).toEqual(args)
        })
      }
    })

    describe("#when bare update is requested", () => {
      test("#then --dry-run prints the pinned npm command without spawning senpi or the package manager", () => {
        const fixture = createFixture()
        stubRegistry(fixture)
        const result = run(fixture, ["update", "--dry-run"], REGISTRY_ENV)
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe(NPM_UPDATE_HINT)
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then --print keeps the print-only answer", () => {
        const fixture = createFixture({ installLayout: "bun" })
        stubRegistry(fixture)
        const result = run(fixture, ["update", "--print"], REGISTRY_ENV)
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe(BUN_UPDATE_HINT)
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then a Bun-managed --dry-run prints bun add -g without a --cwd", () => {
        const fixture = createFixture({ installLayout: "bun" })
        stubRegistry(fixture)
        const result = run(fixture, ["update", "--dry-run"], REGISTRY_ENV)
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe(BUN_UPDATE_HINT)
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then an npm-managed --dry-run keeps the npm update command", () => {
        const fixture = createFixture({ installLayout: "npm" })
        stubRegistry(fixture)
        const result = run(fixture, ["update", "--dry-run"], REGISTRY_ENV)
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe(NPM_UPDATE_HINT)
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then an unknown install layout fails safe to npm on --dry-run", () => {
        const fixture = createFixture({ installLayout: "unknown" })
        stubRegistry(fixture)
        const result = run(fixture, ["update", "--dry-run"], REGISTRY_ENV)
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe(NPM_UPDATE_HINT)
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then executing update spawns the pinned npm command and prints before/after versions", () => {
        const fixture = createFixture()
        stubRegistry(fixture)
        stubPackageManagerSpawn(fixture)
        const result = run(fixture, ["update"], { ...REGISTRY_ENV, FAKE_INSTALLS: PUBLISHED_BETA })
        expect(result.status).toBe(0)
        expect(result.stdout).toContain(NPM_UPDATE_HINT)
        expect(result.stdout).toContain(`omo 1.2.3-test.0 -> ${PUBLISHED_BETA} (engine: senpi 2026.8.9)`)
        const spawned = JSON.parse(readFileSync(fixture.captureFile, "utf8"))
        expect(spawned.command).toBe("npm")
        expect(spawned.args).toEqual(["i", "-g", `omo-ai@${PUBLISHED_BETA}`])
      })

      test("#then a manager exit 0 that leaves the old version fails with the published version and retry command", () => {
        const fixture = createFixture()
        stubRegistry(fixture)
        stubPackageManagerSpawn(fixture)
        const result = run(fixture, ["update"], REGISTRY_ENV)
        expect(result.status).toBe(1)
        expect(result.stderr).toContain(`omo is still 1.2.3-test.0; ${PUBLISHED_BETA} is published`)
        expect(result.stderr).toContain(`retry with: npm i -g omo-ai@${PUBLISHED_BETA}`)
        expect(result.stdout).not.toContain(" -> ")
      })

      test("#then already being on the published version installs nothing", () => {
        const fixture = createFixture()
        stubRegistry(fixture)
        stubPackageManagerSpawn(fixture)
        const result = run(fixture, ["update"], { FAKE_DIST_TAGS: JSON.stringify({ beta: "1.2.3-test.0" }) })
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe("omo 1.2.3-test.0 is up to date (omo-ai@beta is 1.2.3-test.0)")
        expect(existsSync(fixture.captureFile)).toBe(false)
      })

      test("#then an unreachable registry falls back to the unpinned beta spec with a notice", () => {
        const fixture = createFixture()
        stubRegistry(fixture)
        const result = run(fixture, ["update", "--dry-run"])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain("could not confirm the beta omo-ai version")
        expect(result.stdout).toContain("omo is updated via npm: npm i -g omo-ai@beta")
      })

      test("#then executing a Bun-managed update overlays BUN_INSTALL and spawns bun add -g", () => {
        const fixture = createFixture({ installLayout: "bun" })
        stubRegistry(fixture)
        stubPackageManagerSpawn(fixture)
        const result = run(fixture, ["update"], {
          ...REGISTRY_ENV,
          FAKE_INSTALLS: PUBLISHED_BETA,
          BUN_INSTALL: "/wrong",
        })
        expect(result.status).toBe(0)
        expect(result.stdout).toContain(BUN_UPDATE_HINT)
        expect(result.stdout).toContain(`omo 1.2.3-test.0 -> ${PUBLISHED_BETA} (engine: senpi 2026.8.9)`)
        const spawned = JSON.parse(readFileSync(fixture.captureFile, "utf8"))
        expect(spawned.command).toBe("bun")
        expect(spawned.args).toEqual(["add", "-g", "--trust", `omo-ai@${PUBLISHED_BETA}`])
        expect(spawned.env.BUN_INSTALL).toBe(
          fixture.packageRoot.replaceAll("\\", "/").replace(/\/install\/global\/node_modules\/omo-ai$/, ""),
        )
      })

      test("#then a failing package-manager run exits non-zero with the manual command", () => {
        const fixture = createFixture()
        stubRegistry(fixture)
        stubPackageManagerSpawn(fixture)
        // A failed npm exit keeps its log dir on purpose, so it goes under the fixture root that afterEach removes.
        const temp = join(fixture.root, "tmp")
        mkdirSync(temp)
        const result = run(fixture, ["update"], {
          ...REGISTRY_ENV,
          FAKE_EXIT: "7",
          TMPDIR: temp,
          TEMP: temp,
          TMP: temp,
        })
        expect(result.status).toBe(7)
        expect(result.stdout).toContain(NPM_UPDATE_HINT)
        expect(result.stderr).toContain(`retry with: npm i -g omo-ai@${PUBLISHED_BETA}`)
        expect(result.stdout).not.toContain(" -> ")
      })
    })

    describe("#given a legacy Bun global manifest contains the empty dot dependency", () => {
      test("#then launching omo removes only the invalid dependency entry", () => {
        const fixture = createFixture({ installLayout: "bun-legacy" })
        const home = join(fixture.root, "home")
        const manifestPath = join(home, "package.json")
        writeFile(
          manifestPath,
          JSON.stringify({
            dependencies: {
              "": ".",
              "left-pad": "1.3.0",
            },
          }),
        )

        const result = run(fixture, ["--version"], { HOME: home })

        expect(result.status).toBe(0)
        expect(JSON.parse(readFileSync(manifestPath, "utf8")).dependencies).toEqual({
          "left-pad": "1.3.0",
        })
      })

      test("#then a different empty dependency value is preserved", () => {
        const fixture = createFixture({ installLayout: "bun-legacy" })
        const home = join(fixture.root, "home")
        const manifestPath = join(home, "package.json")
        const original = `${JSON.stringify({ dependencies: { "": "file:.", "left-pad": "1.3.0" } }, null, 2)}\n`
        writeFile(manifestPath, original)

        const result = run(fixture, ["--version"], { HOME: home })

        expect(result.status).toBe(0)
        expect(readFileSync(manifestPath, "utf8")).toBe(original)
      })

      test("#then malformed JSON is preserved", () => {
        const fixture = createFixture({ installLayout: "bun-legacy" })
        const home = join(fixture.root, "home")
        const manifestPath = join(home, "package.json")
        const original = "{ not-json\n"
        writeFile(manifestPath, original)

        const result = run(fixture, ["--version"], { HOME: home })

        expect(result.status).toBe(0)
        expect(readFileSync(manifestPath, "utf8")).toBe(original)
      })
    })

    describe("#when ulw-loop is requested", () => {
      test("#then it reports the CLI is unavailable instead of spawning a staged runtime", () => {
        const fixture = createFixture()
        const result = run(fixture, ["ulw-loop", "status", "--json"])

        expect(result.status).toBe(2)
        expect(result.stderr).toContain("OMO_AGENT_TOOLKIT_SDK_ROOT")
        expect(result.stderr).not.toContain("omo_agent_toolkit tool")
      })
    })

    describe("#when the child terminates", () => {
      test("#then exit zero and exit seven propagate", () => {
        const fixture = createFixture()
        expect(run(fixture, ["list"], { FAKE_EXIT: "0" }).status).toBe(0)
        expect(run(fixture, ["list"], { FAKE_EXIT: "7" }).status).toBe(7)
      })

      // Windows has no POSIX signal delivery, so a terminated child reports a null signal there and the
      // launcher has nothing to re-raise.
      test.skipIf(process.platform === "win32")("#then SIGINT is re-raised by the launcher", () => {
        const fixture = createFixture()
        const result = run(fixture, ["list"], { FAKE_SIGNAL: "SIGINT" })
        expect(result.signal).toBe("SIGINT")
      })

      test("#then child stdio remains inherited", () => {
        const fixture = createFixture()
        const result = run(fixture, ["list"], { FAKE_STDOUT: "fixture-stdio" })
        expect(result.status).toBe(0)
        expect(result.stdout).toContain("fixture-stdio")
      })
    })

    describe("#given the senpi CLI is missing", () => {
      test("#then resolution fails with actionable reinstall guidance", () => {
        const fixture = createFixture()
        rmSync(join(fixture.packageRoot, "node_modules", "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"))
        const result = run(fixture, ["say", "hi"])
        expect(result.status).toBe(1)
        expect(result.stderr).toContain("reinstall with: npm i -g omo-ai@beta")
      })

      test("#then a missing dependency fails with the same reinstall guidance", () => {
        const fixture = createFixture()
        rmSync(join(fixture.packageRoot, "node_modules", "@code-yeongyu", "senpi"), { recursive: true })
        const result = run(fixture, ["say", "hi"])
        expect(result.status).toBe(1)
        expect(result.stderr).toContain("could not resolve @code-yeongyu/senpi")
        expect(result.stderr).toContain("reinstall with: npm i -g omo-ai@beta")
      })
    })
  })
})
