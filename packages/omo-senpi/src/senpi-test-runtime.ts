import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// The real host modules every hostless test runs against come from senpi's public package entry.
export {
  AuthStorage,
  convertToLlm,
  createAgentSession,
  createAgentSessionRuntime,
  createEventBus,
  createExtensionRuntime,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  Theme,
} from "@code-yeongyu/senpi"

/** The installed senpi package root, found from its entry whatever directory the entry is built into. */
function senpiPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve("@code-yeongyu/senpi")))
  for (;;) {
    const manifest = join(dir, "package.json")
    if (
      existsSync(manifest) &&
      (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name === "@code-yeongyu/senpi"
    )
      return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error("the installed @code-yeongyu/senpi package root was not found")
    dir = parent
  }
}
const senpiRoot = senpiPackageRoot()
const senpiDistDir = join(senpiRoot, "dist")

// The process-wide MCP service a session's builtin attaches to. Its startup connects outlive
// session_start (they race in the background), so a test that removes its HOME awaits them first.
interface SenpiMcpServerSnapshot {
  readonly name: string
  readonly lifecycleState: string
  readonly generation: number | null
  readonly pid: number | null
}
const mcpServiceModule = (await import(
  pathToFileURL(join(senpiDistDir, "core", "extensions", "builtin", "mcp", "service.js")).href
)) as {
  getMcpService(): {
    whenAttachSettled(timeoutMs?: number): Promise<"settled" | "timeout">
    getServerSnapshots(): readonly SenpiMcpServerSnapshot[]
    getSnapshot(): { readonly connectionCount: number; readonly disposed: boolean }
  }
}

// The loader senpi builds every extension's `pi` with; not on the package entry, so loaded from the dist file.
const extensionLoaderModule = (await import(
  pathToFileURL(join(senpiDistDir, "core", "extensions", "loader.js")).href
)) as {
  loadExtensionFromFactory(
    factory: (pi: unknown) => void | Promise<void>,
    cwd: string,
    eventBus: ReturnType<typeof import("@code-yeongyu/senpi").createEventBus>,
    runtime: object,
  ): Promise<{ readonly path: string }>
}

export const senpiPackageVersion: unknown = (
  JSON.parse(readFileSync(join(senpiRoot, "package.json"), "utf8")) as { version?: unknown }
).version
export const { loadExtensionFromFactory } = extensionLoaderModule
export const { getMcpService } = mcpServiceModule
