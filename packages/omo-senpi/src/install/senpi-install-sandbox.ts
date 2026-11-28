import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { existsSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"

import { resolveAgentHome } from "../components/agent-home/resolve-agent-home"
import { createPluginFixture } from "./install-test-fixture"
import type { SenpiInstallOptions } from "./install-senpi"

/**
 * One scratch root for every Senpi installer test (#13253).
 *
 * The installer falls back to the real home whenever a caller leaves `HOME` and `homeDir` out
 * (`install-senpi.ts` resolves `options.homeDir ?? env.HOME ?? homedir()`), and the launcher it
 * writes lands at `<homeDir>/.local/bin/omo`. A test that fails for the wrong reason must not be
 * able to reach that path: `installerOptions()` re-runs the production resolution chain and
 * refuses, before the installer runs, a home or agent directory that is missing or outside this
 * sandbox root. Test-only module; the production installer keeps its fallbacks unchanged.
 */

/** Refusal raised before any installer write can leave the sandbox root. */
export class SenpiInstallSandboxError extends Error {
  constructor(
    message: string,
    readonly label: string,
    readonly path: string,
    readonly root: string,
  ) {
    super(message)
    this.name = "SenpiInstallSandboxError"
  }
}

export interface SenpiInstallSandboxOverrides {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homeDir?: string
  readonly agentDir?: string
  readonly pluginPath?: string
  readonly platform?: NodeJS.Platform
  readonly runCommand?: SenpiInstallOptions["runCommand"]
}

export interface SenpiInstallSandboxOptions {
  /** Create the plugin fixture inside the root (default); `false` leaves `pluginPath` unset. */
  readonly pluginFixture?: { readonly runtime?: boolean } | false
}

export interface SenpiInstallSandbox {
  readonly root: string
  readonly homeDir: string
  readonly agentDir: string
  readonly pluginPath: string | undefined
  readonly repoRoot: string
  /** Environment every installer call receives: scratch home plus the agent-dir pins. */
  installEnv(): Readonly<Record<string, string>>
  /** Complete environment for a spawned launcher child; resolves every fallback inside the root. */
  childEnv(): Readonly<Record<string, string>>
  /** Installer options with the production resolution chain re-checked against the root. */
  installerOptions(overrides?: SenpiInstallSandboxOverrides): SenpiInstallOptions
  /** Uninstaller options guarded the same way (the uninstaller deletes under the home). */
  uninstallerOptions(overrides?: SenpiInstallSandboxOverrides): SenpiInstallOptions
  dispose(): Promise<void>
}

const repoRoot = resolve(import.meta.dir, "../../../..")

export async function createSenpiInstallSandbox(
  options: SenpiInstallSandboxOptions = {},
): Promise<SenpiInstallSandbox> {
  // A symlinked temp directory (macOS /var) would defeat the prefix containment check, so the
  // root is canonicalized once and every sandbox path derives from the canonical form.
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-senpi-install-sandbox-")))
  const homeDir = join(root, "home")
  const agentDir = join(root, "agent")
  await Promise.all(
    [
      homeDir,
      agentDir,
      join(root, "xdg", "data"),
      join(root, "xdg", "config"),
      join(root, "xdg", "cache"),
      join(root, "xdg", "state"),
      join(root, "tmp"),
    ].map((directory) => mkdir(directory, { recursive: true })),
  )
  const pluginPath =
    options.pluginFixture === false
      ? undefined
      : await createPluginFixture({ runtime: options.pluginFixture?.runtime ?? true, root })
  const sandbox: SenpiInstallSandbox = {
    root,
    homeDir,
    agentDir,
    pluginPath,
    repoRoot,
    installEnv: () => ({
      HOME: homeDir,
      OMO_CODING_AGENT_DIR: agentDir,
      SENPI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      XDG_DATA_HOME: join(root, "xdg", "data"),
      XDG_CONFIG_HOME: join(root, "xdg", "config"),
      XDG_CACHE_HOME: join(root, "xdg", "cache"),
      XDG_STATE_HOME: join(root, "xdg", "state"),
      DO_NOT_TRACK: "1",
    }),
    childEnv: () => ({
      ...sandbox.installEnv(),
      USERPROFILE: homeDir,
      TMPDIR: join(root, "tmp"),
      PATH: process.env.PATH ?? "",
    }),
    installerOptions: (overrides) => buildInstallOptions(sandbox, overrides, { buildRefusal: true }),
    uninstallerOptions: (overrides) => buildInstallOptions(sandbox, overrides, { buildRefusal: false }),
    dispose: () => rm(root, { recursive: true, force: true }),
  }
  return sandbox
}

function buildInstallOptions(
  sandbox: SenpiInstallSandbox,
  overrides: SenpiInstallSandboxOverrides | undefined,
  guards: { readonly buildRefusal: boolean },
): SenpiInstallOptions {
  const env = overrides?.env ?? sandbox.installEnv()
  // The exact production chain from resolveInstallContext, re-run before anything can write.
  const homeDir = overrides?.homeDir ?? env.HOME ?? homedir()
  const agentDir = resolve(overrides?.agentDir ?? resolveAgentHome({ env, homeDir }))
  refuseEscape(sandbox.root, "home directory", homeDir)
  refuseEscape(sandbox.root, "agent directory", agentDir)
  const pluginPath = overrides?.pluginPath ?? sandbox.pluginPath
  // The installer's allowBuild path runs the real build steps in the repo checkout when a caller
  // leaves pluginPath out; a test that also forgot the runCommand stub would execute them.
  // Uninstallers never build, so they take no build refusal.
  if (guards.buildRefusal && pluginPath === undefined && overrides?.runCommand === undefined) {
    throw new SenpiInstallSandboxError(
      `senpi install sandbox refusal: install options without a plugin path or a build stub would run the real build in ${sandbox.repoRoot}`,
      "build command",
      sandbox.repoRoot,
      sandbox.root,
    )
  }
  const options: SenpiInstallOptions = {
    env,
    repoRoot: sandbox.repoRoot,
    homeDir,
    agentDir,
    ...(pluginPath !== undefined ? { pluginPath } : {}),
    ...(overrides?.platform !== undefined ? { platform: overrides.platform } : {}),
    ...(overrides?.runCommand !== undefined ? { runCommand: overrides.runCommand } : {}),
  }
  return options
}

function refuseEscape(root: string, label: string, candidate: string): void {
  if (insideRoot(root, candidate)) return
  throw new SenpiInstallSandboxError(
    `senpi install sandbox refusal: the resolved ${label} ${candidate} is outside the sandbox root ${root}`,
    label,
    candidate,
    root,
  )
}

function insideRoot(root: string, candidate: string): boolean {
  const resolved = existsSync(candidate) ? realpathSync(candidate) : resolve(candidate)
  return resolved === root || resolved.startsWith(root + sep)
}
