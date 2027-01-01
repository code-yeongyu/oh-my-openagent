import { afterEach } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

import { runtimeArtifactPaths, SDK_RUNTIME_STAMP } from "../../plugin/scripts/runtime-files.mjs"
import { resolveAgentHome } from "../components/agent-home/resolve-agent-home"
import type { SenpiInstallOptions } from "./install-senpi"

const REQUIRED_SKILL_NAMES = [
  "ast-grep",
  "browser",
  "coding-agent-sessions",
  "debugging",
  "frontend",
  "git",
  "github",
  "init-deep",
  "lsp-setup",
  "programming",
  "refactor",
  "remove-ai-slops",
  "review-work",
  "ultimate-browsing",
  "ultrawork",
  "ulw-execute",
  "ulw-loop",
  "ulw-plan",
  "ulw-research",
  "visual-qa",
] as const

export async function createPluginFixture(
  options: { readonly runtime?: boolean; readonly parent?: string } = { runtime: true },
): Promise<string> {
  const pluginPath = await mkdtemp(join(options.parent ?? tmpdir(), "omo-senpi-plugin-fixture-"))
  await writeFixtureFile(join(pluginPath, "package.json"), JSON.stringify({ name: "@code-yeongyu/omo-senpi" }))
  await writeFixtureFile(join(pluginPath, "extensions", "omo.js"), "export default {}\n")
  await writeFixtureFile(
    join(pluginPath, "extensions", "omo-task.js"),
    "export const createTaskComponent = () => ({})\n",
  )
  await writeFixtureFile(join(pluginPath, "extensions", "omo-computer-use.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-doctor.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-memfs.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-palace.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-device-account.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-commands.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-session-history.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-recall-store.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-device-service.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-claude-code.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-telemetry-posthog.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-telemetry-otlp.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-sync.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-sync-rpc.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "loro_wasm_bg.wasm"), "")
  await writeFixtureFile(join(pluginPath, "extensions", "CaseFolding.txt"), "")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-thread-client.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-wake.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-telemetry-recovery.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-feedback.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-desktop-toolkit.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-claim-receipt.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-builtin-mcps.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-init-deep-advisor.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-onboarding-scan.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-side-panel.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "assets.generated.json"), "{}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "computer-use", "SKILL.md"), "# computer-use\n")
  await writeFixtureFile(join(pluginPath, "extensions", "mcp-seed-catalogs.json"), "{}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit-sdk", "sdk.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "bunshin-ts", "sdk.js"), "export {}\n")
  for (const artifact of runtimeArtifactPaths()) await writeFixtureFile(join(pluginPath, artifact), "export {}\n")
  // The shared chunks are the ones the build's stamp.json lists (#15857).
  const chunk = "chunk-fixture0-AAAAAAAAAAAAAAAA.js"
  await writeFixtureFile(
    join(pluginPath, SDK_RUNTIME_STAMP),
    `${JSON.stringify({ stamp: "fixture", chunks: [chunk] })}\n`,
  )
  await writeFixtureFile(join(pluginPath, "runtime", "omo-sdk", chunk), "export {}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "thread-sdk", "sdk.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "remote-sdk", "sdk.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-member.js"), "export default {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "memory-run-supervisor.mjs"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "gateway-store-worker.mjs"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-computer-run-worker.mjs"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "quickjs.wasm"), "")
  await writeFixtureFile(join(pluginPath, "extensions", "reflection-persona.md"), "# reflection persona fixture\n")
  await writeFixtureFile(join(pluginPath, "extensions", "dream-persona.md"), "# dream persona fixture\n")
  await writeFixtureFile(join(pluginPath, "extensions", "facts-persona.md"), "# facts persona fixture\n")
  await writeFixtureFile(join(pluginPath, "extensions", "kibitzer-persona.md"), "# kibitzer persona fixture\n")
  for (const skillName of REQUIRED_SKILL_NAMES) {
    await writeFixtureFile(join(pluginPath, "skills", skillName, "SKILL.md"), `# ${skillName}\n`)
  }
  // The browser skill's bundled omowright runtime is a required payload artifact (issue #9661);
  // the fixture mirrors the required set so the installer's integrity check passes.
  await writeFixtureFile(join(pluginPath, "skills", "browser", "runtime", "omowright", "index.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "skills", "browser", "runtime", "omowright", "page-bundle.js"), "\n")
  // Credential-gated skill: staged outside pi.skills but still a required payload artifact.
  await writeFixtureFile(join(pluginPath, "skills-conditional", "x-search", "SKILL.md"), "# x-search\n")
  await writeFixtureFile(join(pluginPath, "scripts", "install.mjs"), "#!/usr/bin/env node\n")
  // The task daemon's launch spec is a required root-level artifact; the installer's integrity
  // check refuses a payload without it.
  await writeFixtureFile(
    join(pluginPath, "daemon-launch-spec.json"),
    '{"spec_version":1,"core":{"session_runtime":"in-process","multi_session":true,"extensions":["."]},"tunables":{},"env":{}}\n',
  )
  if (options.runtime !== false) {
    const astGrepRuntime = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    await writeFixtureFile(astGrepRuntime, "console.log('ast-grep')\n")
    await chmod(astGrepRuntime, 0o755)
    const astGrepRuntimeBytes = await readFile(astGrepRuntime)
    await writeFixtureFile(
      join(pluginPath, "runtime", "ast-grep-mcp", "manifest.json"),
      `${JSON.stringify(
        {
          sha256: createHash("sha256").update(astGrepRuntimeBytes).digest("hex"),
          mode: 0o755,
          stagedAtUtc: "2026-08-03T00:00:00.000Z",
        },
        null,
        2,
      )}\n`,
    )
    await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit", "cli.js"), "export {}\n")
    await writeFixtureFile(
      join(pluginPath, "runtime", "agent-toolkit", "ulw-loop", "cli.js"),
      "console.log('ulw-loop')\n",
    )
    await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit", "omo-agent-toolkit"), "#!/bin/sh\n")
    await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit", "omo-agent-toolkit.cmd"), "@echo off\r\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "cli.js"), "console.log('cli')\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "index.js"), "export {}\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "index.d.ts"), "export {}\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "daemon-client.js"), "export {}\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "daemon-client.d.ts"), "export {}\n")
    await writeFixtureFile(
      join(pluginPath, "runtime", "lsp-daemon", "dist", "package.json"),
      JSON.stringify({ version: "0.1.0" }),
    )
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", ".omo-runtime-manifest.json"), "{}\n")
  }
  return pluginPath
}

export async function writeFixtureFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, "utf8")
}

/**
 * One temp root per test holding the home, the XDG dirs and the agent dir (#13253). Every install, uninstall, launcher
 * write and launcher spawn a test runs takes its home, environment and scratch dirs from here, so a case cannot reach
 * the real home by omitting HOME: `installOptions` always passes `homeDir` and a full environment, and refuses a
 * home or agent dir that resolves outside the root before the installer runs.
 */
export interface InstallSandbox {
  readonly root: string
  readonly homeDir: string
  readonly agentDir: string
  /** The environment an install runs with: home, XDG dirs and every agent-dir variable inside the root. */
  readonly env: Readonly<Record<string, string>>
  /** Options for runSenpiInstaller / runSenpiUninstaller; a case's own `env` entries are merged over the sandbox's. */
  readonly installOptions: (options?: SenpiInstallOptions) => SenpiInstallOptions
  /** A scratch directory inside the root. */
  readonly tempDir: (prefix: string) => string
  /** A packed-plugin fixture inside the root. */
  readonly pluginFixture: (options?: { readonly runtime?: boolean }) => Promise<string>
  /**
   * The explicit environment of a spawned installer or launcher: only the OS basics (PATH and the Windows system
   * variables) and the test guards' opt-outs come from this process; home, XDG, temp and agent dirs come from the
   * sandbox, and no inherited engine, plugin or agent-dir variable reaches the child.
   */
  readonly spawnEnv: (extra?: Readonly<Record<string, string>>) => Record<string, string>
  readonly dispose: () => void
}

const AGENT_DIR_VARIABLES = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const
const INHERITED_SPAWN_VARIABLES = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "OMO_DISABLE_POSTHOG",
]

function insideRoot(root: string, path: string): boolean {
  const offset = relative(root, resolve(path))
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset))
}

function createInstallSandbox(): InstallSandbox {
  const root = mkdtempSync(join(tmpdir(), "omo-senpi-install-sandbox-"))
  const homeDir = join(root, "home")
  const agentDir = join(root, "agent")
  for (const dir of [homeDir, agentDir]) mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
  }
  for (const name of AGENT_DIR_VARIABLES) env[name] = agentDir
  const refuseOutside = (what: string, path: string): void => {
    if (!insideRoot(root, path)) throw new Error(`install sandbox: ${what} ${path} is outside ${root}`)
  }
  return {
    root,
    homeDir,
    agentDir,
    env,
    installOptions: (options = {}) => {
      const merged = { ...options, homeDir: options.homeDir ?? homeDir, env: { ...env, ...options.env } }
      refuseOutside("home", merged.homeDir)
      refuseOutside("agent dir", merged.agentDir ?? resolveAgentHome({ env: merged.env, homeDir: merged.homeDir }))
      return merged
    },
    tempDir: (prefix) => mkdtempSync(join(root, prefix)),
    pluginFixture: (options = {}) => createPluginFixture({ runtime: options.runtime ?? true, parent: root }),
    spawnEnv: (extra = {}) => {
      const inherited: Record<string, string> = {}
      for (const name of INHERITED_SPAWN_VARIABLES) {
        const value = process.env[name]
        if (value !== undefined) inherited[name] = value
      }
      return { ...inherited, TMPDIR: root, TEMP: root, TMP: root, ...env, ...extra }
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** Call at a test file's top level: returns a sandbox factory whose sandboxes are removed after each test. */
export function useInstallSandboxes(): () => InstallSandbox {
  const live: InstallSandbox[] = []
  afterEach(() => {
    for (const sandbox of live.splice(0)) sandbox.dispose()
  })
  return () => {
    const sandbox = createInstallSandbox()
    live.push(sandbox)
    return sandbox
  }
}
