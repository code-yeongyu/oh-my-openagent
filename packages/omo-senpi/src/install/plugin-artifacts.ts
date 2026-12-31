import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { access, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"

import { PERSONA_ASSET_FILES } from "@oh-my-opencode/memory-core/personas"

import {
  RUNTIME_IMPORT_MAP,
  runtimeArtifactPaths,
  SDK_RUNTIME_STAMP,
  sdkRuntimeChunkPaths,
} from "../../plugin/scripts/runtime-files.mjs"
import { isRecord } from "./senpi-settings"

export const REQUIRED_PLUGIN_ARTIFACTS: readonly string[] = [
  join("extensions", "omo.js"),
  join("extensions", "omo-task.js"),
  join("extensions", "omo-computer-use.js"),
  join("extensions", "omo-memory-doctor.js"),
  join("extensions", "omo-memory-memfs.js"),
  join("extensions", "omo-memory-palace.js"),
  join("extensions", "omo-device-account.js"),
  join("extensions", "omo-memory-commands.js"),
  join("extensions", "omo-session-history.js"),
  join("extensions", "omo-recall-store.js"),
  join("extensions", "omo-device-service.js"),
  join("extensions", "omo-claude-code.js"),
  join("extensions", "omo-telemetry-posthog.js"),
  join("extensions", "omo-telemetry-otlp.js"),
  // The sync engine sidecar and the Loro wasm it loads from beside itself.
  join("extensions", "omo-memory-sync.js"),
  join("extensions", "omo-memory-sync-rpc.js"),
  join("extensions", "loro_wasm_bg.wasm"),
  join("extensions", "CaseFolding.txt"),
  join("extensions", "omo-thread-client.js"),
  // The wake runtime sidecar: the thread component's wake shells load it lazily (#13511).
  join("extensions", "omo-wake.js"),
  join("extensions", "omo-telemetry-recovery.js"),
  join("extensions", "omo-feedback.js"),
  join("extensions", "omo-desktop-toolkit.js"),
  join("extensions", "omo-claim-receipt.js"),
  join("extensions", "omo-builtin-mcps.js"),
  join("extensions", "omo-init-deep-advisor.js"),
  join("extensions", "omo-onboarding-scan.js"),
  join("extensions", "omo-side-panel.js"),
  join("extensions", "assets.generated.json"),
  // The skill of the computer eval binding, which the component contributes from here.
  join("extensions", "computer-use", "SKILL.md"),
  // The built-in MCP seed lists the extension reads beside omo.js.
  join("extensions", "mcp-seed-catalogs.json"),
  join("extensions", "omo-member.js"),
  join("extensions", "memory-run-supervisor.mjs"),
  // The thread gateway store worker: the inbox drain cannot open its store without it.
  join("extensions", "gateway-store-worker.mjs"),
  // The computer.run QuickJS cell worker and the wasm it loads, beside omo-computer-use.js.
  join("extensions", "omo-computer-run-worker.mjs"),
  join("extensions", "quickjs.wasm"),
  ...PERSONA_ASSET_FILES.map((filename) => join("extensions", filename)),
  join("skills", "ast-grep", "SKILL.md"),
  join("skills", "browser", "SKILL.md"),
  // The bundled omowright runtime the browser skill loads at runtime (issue #9661): staged by
  // build:materialize-frontend and gitignored, so it must be required explicitly or a payload
  // without it ships a browser skill whose loadOmowright() always fails.
  join("skills", "browser", "runtime", "omowright", "index.js"),
  // index.js reads page-bundle.js from beside itself when it is imported, so a payload with only
  // index.js fails the same way (#9661).
  join("skills", "browser", "runtime", "omowright", "page-bundle.js"),
  join("skills", "coding-agent-sessions", "SKILL.md"),
  join("skills", "debugging", "SKILL.md"),
  join("skills", "frontend", "SKILL.md"),
  join("skills", "git", "SKILL.md"),
  join("skills", "github", "SKILL.md"),
  join("skills", "init-deep", "SKILL.md"),
  join("skills", "lsp-setup", "SKILL.md"),
  join("skills", "programming", "SKILL.md"),
  join("skills", "refactor", "SKILL.md"),
  join("skills", "remove-ai-slops", "SKILL.md"),
  join("skills", "review-work", "SKILL.md"),
  join("skills", "ultimate-browsing", "SKILL.md"),
  join("skills", "ultrawork", "SKILL.md"),
  join("skills", "ulw-execute", "SKILL.md"),
  join("skills", "ulw-loop", "SKILL.md"),
  join("skills", "ulw-plan", "SKILL.md"),
  join("skills", "ulw-research", "SKILL.md"),
  join("skills", "visual-qa", "SKILL.md"),
  join("skills-conditional", "x-search", "SKILL.md"),
  join("runtime", "agent-toolkit-sdk", "sdk.js"),
  join("runtime", "bunshin-ts", "sdk.js"),
  ...runtimeArtifactPaths(),
  SDK_RUNTIME_STAMP,
  RUNTIME_IMPORT_MAP,
  join("runtime", "thread-sdk", "sdk.js"),
  join("runtime", "remote-sdk", "sdk.js"),
  join("runtime", "ast-grep-mcp", "cli.js"),
  join("runtime", "lsp-daemon", "dist", "cli.js"),
  join("runtime", "lsp-daemon", "dist", "index.js"),
  join("runtime", "lsp-daemon", "dist", "index.d.ts"),
  join("runtime", "lsp-daemon", "dist", "daemon-client.js"),
  join("runtime", "lsp-daemon", "dist", "daemon-client.d.ts"),
  join("runtime", "lsp-daemon", "dist", "package.json"),
  join("runtime", "lsp-daemon", "dist", ".omo-runtime-manifest.json"),
  join("scripts", "install.mjs"),
  // The task daemon's launch spec: without it `omo daemon run` fails closed on every install.
  "daemon-launch-spec.json",
]

export async function ensurePluginArtifacts(context: {
  readonly allowBuild: boolean
  readonly runCommand: (command: string, args: readonly string[], options: { readonly cwd: string }) => Promise<void>
  readonly pluginPath: string
  readonly repoRoot: string
  readonly platform: NodeJS.Platform
}): Promise<void> {
  if (context.allowBuild) {
    await context.runCommand("node", [join(context.pluginPath, "scripts", "build-extension.mjs")], {
      cwd: context.repoRoot,
    })
    // #13232: record the commit this in-tree build was made from, for the local launcher's stale-build warning.
    await context.runCommand("node", [join(context.pluginPath, "scripts", "build-stamp.mjs")], {
      cwd: context.repoRoot,
    })
    await context.runCommand(
      "node",
      [join("packages", "omo-codex", "plugin", "scripts", "materialize-shared-upstreams.mjs")],
      { cwd: context.repoRoot },
    )
    await context.runCommand("node", [join(context.pluginPath, "scripts", "sync-skills.mjs")], {
      cwd: context.repoRoot,
    })
    await context.runCommand("node", [join(context.pluginPath, "scripts", "build-install.mjs")], {
      cwd: context.repoRoot,
    })
    await context.runCommand("node", [join(context.pluginPath, "scripts", "stage-lsp-daemon-runtime.mjs")], {
      cwd: context.repoRoot,
    })
    await context.runCommand("node", [join(context.pluginPath, "scripts", "stage-ast-grep-mcp-runtime.mjs")], {
      cwd: context.repoRoot,
    })
    await context.runCommand("node", [join(context.pluginPath, "scripts", "stage-x-search-skill.mjs")], {
      cwd: context.repoRoot,
    })
  }

  if (await hasMissingPluginArtifact(context.pluginPath)) {
    throw new Error(`Packed omo-senpi plugin is missing required runtime artifacts at ${context.pluginPath}`)
  }

  await verifyAstGrepRuntimeIntegrity(context.pluginPath, context.platform)
}

async function hasMissingPluginArtifact(pluginPath: string): Promise<boolean> {
  for (const artifact of REQUIRED_PLUGIN_ARTIFACTS) {
    if (!(await fileExists(join(pluginPath, artifact)))) return true
  }
  // The chunks the SDK runtime files share (#15857) are named by their build, so the build's stamp.json lists them; a
  // listed chunk that is absent, or a list that does not read, is a missing artifact like any other.
  let chunks: string[]
  try {
    chunks = sdkRuntimeChunkPaths(await readFile(join(pluginPath, SDK_RUNTIME_STAMP), "utf8"))
  } catch {
    return true
  }
  for (const chunk of chunks) if (!(await fileExists(join(pluginPath, chunk)))) return true
  return false
}

async function verifyAstGrepRuntimeIntegrity(pluginPath: string, platform: NodeJS.Platform): Promise<void> {
  const runtimeEntry = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
  const manifestPath = join(dirname(runtimeEntry), "manifest.json")
  let runtimeStat
  try {
    runtimeStat = await stat(runtimeEntry)
    if (!runtimeStat.isFile()) throw new Error("runtime is not a file")
    await access(runtimeEntry, constants.R_OK | constants.X_OK)
  } catch (error) {
    throw astGrepIntegrityError(runtimeEntry, `runtime is unreadable or non-executable: ${messageOf(error)}`)
  }

  if (!(await fileExists(manifestPath))) {
    throw astGrepIntegrityError(runtimeEntry, `manifest is missing: ${manifestPath}`)
  }

  let manifest: unknown
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  } catch (error) {
    throw astGrepIntegrityError(runtimeEntry, `manifest is unreadable or invalid JSON: ${messageOf(error)}`)
  }
  if (!isAstGrepRuntimeManifest(manifest)) {
    throw astGrepIntegrityError(runtimeEntry, `manifest is malformed: ${manifestPath}`)
  }

  let actualSha256: string
  try {
    actualSha256 = createHash("sha256")
      .update(await readFile(runtimeEntry))
      .digest("hex")
  } catch (error) {
    throw astGrepIntegrityError(runtimeEntry, `runtime hash could not be computed: ${messageOf(error)}`)
  }
  if (actualSha256 !== manifest.sha256) {
    throw astGrepIntegrityError(runtimeEntry, `sha256 mismatch: manifest=${manifest.sha256} actual=${actualSha256}`)
  }

  const actualMode = runtimeStat.mode & 0o777
  if (platform !== "win32" && actualMode !== manifest.mode) {
    throw astGrepIntegrityError(runtimeEntry, `mode mismatch: manifest=${manifest.mode} actual=${actualMode}`)
  }
}

function isAstGrepRuntimeManifest(
  value: unknown,
): value is { readonly sha256: string; readonly mode: number; readonly stagedAtUtc: string } {
  if (!isRecord(value)) return false
  return (
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    typeof value.mode === "number" &&
    Number.isInteger(value.mode) &&
    typeof value.stagedAtUtc === "string" &&
    !Number.isNaN(Date.parse(value.stagedAtUtc))
  )
}

function astGrepIntegrityError(runtimeEntry: string, reason: string): Error {
  return new Error(`Packed omo-senpi plugin ast-grep MCP runtime integrity error at ${runtimeEntry}: ${reason}`)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false
    throw error
  }
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}
