import { readFileSync } from "node:fs"
import { join } from "node:path"

import { senpiPackageRoot } from "../test-support/senpi-package-root"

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

// The loader senpi builds every extension's `pi` with, and the process-wide MCP service a session's builtin attaches to
// (its startup connects outlive session_start, so a test that removes its HOME awaits them first).
export { loadExtensionFromFactory } from "@code-yeongyu/senpi/extension-host"
export { getMcpService } from "@code-yeongyu/senpi/mcp"

// The installed package's own version (senpi's VERSION follows the launcher's package-dir override).
export const senpiPackageVersion = (
  JSON.parse(readFileSync(join(senpiPackageRoot(), "package.json"), "utf8")) as { version: string }
).version
