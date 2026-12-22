import { join, resolve } from "node:path"
import { existsSync } from "node:fs"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import {
  installCachedPlugin,
  linkCachedPluginBins,
  linkRootRuntimeBin,
  pruneMarketplaceCache,
  pruneMarketplacePluginCaches,
} from "./codex-cache"
import { writeCachedMarketplaceManifest } from "./codex-cached-marketplace-manifest"
import { shouldBuildSourcePackages } from "./codex-package-layout"
import { updateCodexConfig } from "./codex-config-toml"
import { trustedHookStatesForPlugin } from "./codex-hook-trust"
import { prepareGitBashForInstall, resolveGitBashForCurrentProcess } from "./git-bash"
import { linkInstalledPluginAgents } from "./install-codex-agents"
import { readMarketplace, readPluginManifest, resolvePluginSource, validatePathSegment } from "./codex-marketplace"
import type { MarketplaceSnapshotPluginSource } from "./codex-marketplace-snapshot"
import {
  readDistributionManifest,
  resolveLazyCodexPluginVersion,
  stampLazyCodexPluginVersion,
  writeLazyCodexInstallSnapshot,
} from "./lazycodex-version-stamp"
import { defaultRunCommand } from "./codex-process"
import { repairProjectLocalCodexArtifactsBestEffort } from "./codex-project-local-cleanup-best-effort"
import { reapLspDaemons } from "./lsp-daemon-reaper"
import { resolveCodexInstallerBinDir } from "./codex-installer-bin-dir"
import { writeInstalledCodexBinDir } from "./codex-installed-bin-dir"
import { removeGitBashHooksOffWindows } from "./codex-git-bash-hooks"
import { pinWindowsPowerShellInHooks } from "./codex-windows-powershell"
import { installAstGrepForCodex } from "./install-ast-grep-sg"
import { trackCodexInstallTelemetry } from "./codex-install-telemetry"
import { removeLegacyClaudeHooks, resolveClaudeHome } from "./legacy-claude-install"
import type { CodexInstallOptions, CodexInstallResult, CodexMarketplaceSource, InstalledPlugin } from "./types"

const SISYPHUS_LEGACY_CACHE_MARKETPLACES = ["lazycodex", "code-yeongyu-codex-plugins"] as const

export async function runCodexInstaller(options: CodexInstallOptions = {}): Promise<CodexInstallResult> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const repoRoot = resolve(options.repoRoot ?? findRepoRoot({ importerDir: import.meta.dir, env }))
  const codexHome = resolve(options.codexHome ?? env.CODEX_HOME ?? join(userHomeDir(), ".codex"))
  const projectDirectory = resolve(options.projectDirectory ?? env.OMO_CODEX_PROJECT ?? process.cwd())
  const binDir = resolveCodexInstallerBinDir({ binDir: options.binDir, codexHome, env })
  const runCommand = options.runCommand ?? defaultRunCommand
  const log = options.log ?? (() => undefined)
  const buildSource = await shouldBuildSourcePackages(repoRoot)
  const versionOverride = env.LAZYCODEX_DEV_VERSION?.trim() || undefined

  const gitBashResolution = await prepareGitBashForInstall({
    platform,
    env,
    resolveGitBash:
      platform === "win32"
        ? (options.gitBashResolver ?? (() => resolveGitBashForCurrentProcess({ platform, env })))
        : undefined,
  })
  if (!gitBashResolution.found) {
    throw new Error(gitBashResolution.installHint)
  }

  const codexPackageRoot = join(repoRoot, "packages", "omo-codex")
  const marketplace = await readMarketplace(repoRoot, {
    marketplacePath: join(codexPackageRoot, "marketplace.json"),
  })
  const distributionManifest = await readDistributionManifest(repoRoot, env)

  const installed: InstalledPlugin[] = []
  const pluginSources: MarketplaceSnapshotPluginSource[] = []
  for (const entry of marketplace.plugins) {
    const sourcePath = resolvePluginSource(codexPackageRoot, entry, { pathOverride: "./plugin" })
    const manifest = await readPluginManifest(sourcePath)
    if (manifest.name !== entry.name) {
      throw new Error(
        `plugin manifest name ${JSON.stringify(manifest.name)} does not match marketplace name ${JSON.stringify(entry.name)}`,
      )
    }

    const version = resolveLazyCodexPluginVersion({
      manifestVersion: manifest.version,
      marketplaceName: marketplace.name,
      pluginName: entry.name,
      distributionManifest,
      versionOverride,
    })
    validatePathSegment(version, "plugin version")
    log(`Building ${entry.name}@${version}`)

    const plugin = await installCachedPlugin({
      buildSource,
      codexHome,
      env,
      marketplaceName: marketplace.name,
      name: entry.name,
      runCommand,
      sourcePath,
      version,
    })
    if (marketplace.name === "sisyphuslabs" && plugin.name === "omo") {
      await stampLazyCodexPluginVersion({ pluginRoot: plugin.path, version })
      await writeLazyCodexInstallSnapshot({ pluginRoot: plugin.path, distributionManifest })
      // `CODEX_LOCAL_BIN_DIR` is often a one-shot override, so uninstall cannot recompute this
      // location from the environment later; record it while it is known.
      await writeInstalledCodexBinDir({ pluginRoot: plugin.path, binDir })
      await removeGitBashHooksOffWindows({ platform, pluginRoot: plugin.path })
      await pinWindowsPowerShellInHooks({
        env,
        platform,
        pluginRoot: plugin.path,
        ...(options.windowsPathFacts === undefined ? {} : { facts: options.windowsPathFacts }),
      })
    }

    const links = await linkCachedPluginBins({ binDir, pluginRoot: plugin.path, platform })
    for (const link of links) {
      log(`Linked ${link.name} -> ${link.target}`)
    }
    if (marketplace.name === "sisyphuslabs" && plugin.name === "omo") {
      const runtimeLink = await linkRootRuntimeBin({ binDir, codexHome, repoRoot, platform })
      if (runtimeLink !== null) log(`Linked ${runtimeLink.name} -> ${runtimeLink.target}`)
      else
        log(
          `Warning: skipped the omo-agent-toolkit runtime wrapper because ${join(repoRoot, "dist", "cli", "index.js")} is missing; omo-agent-toolkit ulw-loop commands will be unavailable until a package shipping dist/cli is installed`,
        )
    }
    pluginSources.push({ name: entry.name, sourcePath })
    installed.push(plugin)
  }

  await installAstGrepForCodex({
    codexHome,
    installed,
    installer: options.astGrepInstaller,
    log,
    platform,
  })

  const agentConfigs = await linkInstalledPluginAgents({
    codexHome,
    projectDirectory,
    env,
    platform,
    log,
    marketplace,
    installed,
    pluginSources,
  })

  const trustedHookStates = (
    await Promise.all(
      installed.map((plugin) =>
        trustedHookStatesForPlugin({
          marketplaceName: marketplace.name,
          platform,
          pluginName: plugin.name,
          pluginRoot: plugin.path,
        }),
      ),
    )
  ).flat()

  await pruneMarketplaceCache({
    codexHome,
    marketplaceName: marketplace.name,
    keepPluginNames: marketplace.plugins.map((plugin) => plugin.name),
  })
  for (const legacyMarketplaceName of legacyCacheMarketplaces(marketplace.name)) {
    await pruneMarketplacePluginCaches({
      codexHome,
      marketplaceName: legacyMarketplaceName,
      pluginNames: marketplace.plugins.map((plugin) => plugin.name),
    })
  }

  const legacyDaemonCleanup = await reapLspDaemons(codexHome).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    log(`Warning: skipped legacy Codex LSP daemon cleanup: ${message}`)
    return []
  })
  for (const cleanup of legacyDaemonCleanup) {
    if (cleanup.status !== "deferred") continue
    log(`Warning: deferred legacy Codex LSP daemon cleanup for v${cleanup.version}: ${cleanup.reason}`)
  }

  const marketplaceRoot = join(codexHome, "plugins", "cache", marketplace.name)
  await writeCachedMarketplaceManifest({
    marketplaceName: marketplace.name,
    marketplaceRoot,
    plugins: installed,
  })

  const configPath = join(codexHome, "config.toml")
  await updateCodexConfig({
    configPath,
    repoRoot: codexPackageRoot,
    marketplaceName: marketplace.name,
    marketplaceSource: codexMarketplaceSource(marketplaceRoot),
    pluginNames: marketplace.plugins.map((plugin) => plugin.name),
    platform,
    gitBashEnabled: platform === "win32" && gitBashResolution.found,
    trustedHookStates,
    agentConfigs,
    autonomousPermissions: options.autonomousPermissions !== false,
    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
  })

  const projectCleanup = await repairProjectLocalCodexArtifactsBestEffort({
    startDirectory: projectDirectory,
    codexHome,
    log,
  })
  for (const configCleanup of projectCleanup.configs) {
    if (!configCleanup.changed) continue
    log(`Repaired project Codex config ${configCleanup.configPath} (backup: ${configCleanup.backupPath})`)
  }
  for (const artifact of projectCleanup.artifacts) {
    log(`Found project-local legacy artifact ${artifact.path}; left in place`)
  }

  const claudeHome = resolveClaudeHome(env)
  const legacyClaude = await removeLegacyClaudeHooks(claudeHome).catch((error: unknown) => {
    log(`Could not check ${claudeHome} for hooks of an old lazycodex install: ${String(error)}`)
    return undefined
  })
  if (legacyClaude !== undefined)
    log(
      `Removed ${legacyClaude.removed} hooks of an old lazycodex install from Claude Code (backup: ${legacyClaude.backupPath}). Its files stay in ${join(claudeHome, "omo")}`,
    )

  await trackCodexInstallTelemetry(env)

  return {
    marketplaceName: marketplace.name,
    installed,
    configPath,
    codexHome,
    gitBashPath: gitBashResolution.path,
    projectCleanup,
  }
}

export { resolveCodexInstallerBinDir } from "./codex-installer-bin-dir"

function legacyCacheMarketplaces(marketplaceName: string): readonly string[] {
  return marketplaceName === "sisyphuslabs" ? SISYPHUS_LEGACY_CACHE_MARKETPLACES : []
}

// oh-my-openagent carried the plugin tree before it became a thin wrapper over oh-my-opencode, which carries it now.
const CODEX_PLUGIN_CARRIER_PACKAGES = ["oh-my-openagent", "oh-my-opencode"] as const

export function findRepoRootFromImporter(importerDir: string): string {
  let current = importerDir
  for (let depth = 0; depth <= 7; depth += 1) {
    if (isRepoRootWithCodexPlugin(current)) return current
    for (const packageName of CODEX_PLUGIN_CARRIER_PACKAGES) {
      for (const packageRoot of [join(current, "node_modules", packageName), join(current, packageName)]) {
        if (isRepoRootWithCodexPlugin(packageRoot)) return packageRoot
      }
    }
    current = resolve(current, "..")
  }
  throw new Error(
    "Unable to locate vendored Codex plugin: expected packages/omo-codex/plugin/.codex-plugin/plugin.json in this package or a sibling oh-my-openagent or oh-my-opencode package within 7 parent levels",
  )
}

export function findRepoRoot(input: {
  readonly importerDir: string
  readonly env?: { readonly [key: string]: string | undefined }
}): string {
  const wrapperPackageRoot = input.env?.OMO_WRAPPER_PACKAGE_ROOT
  if (wrapperPackageRoot !== undefined && wrapperPackageRoot.trim().length > 0) {
    const resolvedWrapperPackageRoot = resolve(wrapperPackageRoot)
    if (isRepoRootWithCodexPlugin(resolvedWrapperPackageRoot)) return resolvedWrapperPackageRoot
  }
  return findRepoRootFromImporter(input.importerDir)
}

function isRepoRootWithCodexPlugin(repoRoot: string): boolean {
  return existsSync(join(repoRoot, "packages", "omo-codex", "plugin", ".codex-plugin", "plugin.json"))
}

function codexMarketplaceSource(marketplaceRoot: string): CodexMarketplaceSource {
  return { sourceType: "local", source: marketplaceRoot }
}
