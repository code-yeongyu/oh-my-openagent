import { existsSync } from "node:fs"
import { delimiter, join } from "node:path"
import { buildLabel, parseBuildInfo } from "./build-info"
import { canonicalAgentDir, ensureAgentDir } from "./bin/lib/agent-dir.js"
import { OMO_BRAND_LOGO } from "./bin/lib/brand-logo.generated.js"
import { nearestNodeBin, readJson } from "./bin/lib/package-paths.js"
import { INSTALLED_LAUNCHER_ENV } from "../omo-senpi/src/components/thread/wake/installed-launcher-env"

/** `launcher`: the installed binary this runtime was handed off from; an engine re-run has none and keeps the inherited one. */
export function remapSenpiEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  execDir: string,
  launcher?: string,
): NodeJS.ProcessEnv {
  const env = { ...source }
  if (launcher !== undefined) env[INSTALLED_LAUNCHER_ENV] = launcher
  delete env.OMO_BIN
  delete env.SENPI_BIN
  const agentDir = canonicalAgentDir(env)
  ensureAgentDir(agentDir)
  env.OMO_CODING_AGENT_DIR = agentDir
  env.SENPI_CODING_AGENT_DIR = agentDir
  // The engine resolves its package dir from PACKAGE_DIR before falling back to
  // dirname(process.execPath). Provisioning can complete without a re-exec (and the
  // size guard in materializeProvisionedExecutable makes that path common), so
  // execPath may stay at the user's install path while the payload lives under
  // execDir - pin the root explicitly rather than trusting the running image.
  env.OMO_PACKAGE_DIR = execDir
  env.SENPI_PACKAGE_DIR = execDir
  env.OMO_NATIVE = "1"
  env.SENPI_RUNTIME = process.versions.bun ? "bun" : "node"
  let displayVersion = "unknown"
  let devCommand: string | undefined
  let devUpdateCommand: string | undefined
  let changelogVersion: string | undefined
  try {
    const stamped = readJson(join(execDir, "package.json")) as { version?: string; omoBuild?: unknown }
    displayVersion = typeof stamped.version === "string" ? stamped.version : "unknown"
    // Google identifies apps on its per-user quota route by `<product>/<semver>`: the stamped package version, never a
    // dev build label. The engine registers that provider only when OMO_GOOGLE_PER_USER_QUOTA and omo's own client
    // are also set, so this alone turns nothing on (#16504).
    if (typeof stamped.version === "string") {
      const googleUserAgent = `omo/${stamped.version}`
      env.OMO_GOOGLE_PER_USER_QUOTA_USER_AGENT = googleUserAgent
      env.OMO_GOOGLE_ANTIGRAVITY_USER_AGENT = googleUserAgent
    }
    const info = parseBuildInfo(stamped.omoBuild)
    if (info !== undefined) {
      devCommand = info.command
      devUpdateCommand = `rebuild with: bun run ${info.command}`
      displayVersion = buildLabel(info)
    } else {
      const pluginManifest = readJson(join(execDir, "plugin", "package.json")) as { version?: string }
      changelogVersion = typeof pluginManifest.version === "string" ? pluginManifest.version : undefined
    }
  } catch {
    /* test fixtures may omit the sibling manifest */
  }
  env.SENPI_BRAND = JSON.stringify({
    name: "OmO",
    logo: OMO_BRAND_LOGO,
    command: devCommand ?? "omo",
    displayVersion,
    configDir: ".omo",
    flatLayout: false,
    envPrefix: "OMO",
    userAgent: "omo",
    originator: "omo",
    // The plugin buildSenpiArgs prepends with --extension, so an attaching start never counts it as a user flag (#14465).
    extensions: [join(execDir, "plugin")],
    changelog: {
      path: join(execDir, "plugin", "CHANGELOG.md"),
      ...(changelogVersion === undefined ? {} : { version: changelogVersion }),
    },
    update: {
      packageName: "omo-ai",
      distTag: displayVersion.includes("-") ? "beta" : "latest",
      command: devUpdateCommand ?? "omo update",
      changelogUrl: "https://github.com/code-yeongyu/oh-my-openagent/releases",
    },
  })
  const binDir = nearestNodeBin(execDir)
  if (binDir) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH"
    env[pathKey] = env[pathKey] ? `${binDir}${delimiter}${env[pathKey]}` : binDir
    const shim = join(binDir, process.platform === "win32" ? "senpi.cmd" : "senpi")
    if (existsSync(shim)) env.SENPI_BIN = shim
  }
  env.OMO_BIN = join(execDir, process.platform === "win32" ? "omo.exe" : "omo")
  return env
}
