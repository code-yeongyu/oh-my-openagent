import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const OPENCODE_ROUTING_NOTICE_MIGRATION_ID = "2026-09-opencode-routing-notice"

type RoutingNoticeOptions = {
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly homeDir: string
  readonly targetPath: string
}

/**
 * Whether the OpenCode routing notice can have anything to report. It only looks for traces: an OpenCode config
 * folder, a migration backup of one, or an `[opencode]` block. A yes loads the conversion, which then decides; most
 * starts have no trace and never load it.
 */
export function mayReportOpenCodeRouting({ environment, homeDir, targetPath }: RoutingNoticeOptions): boolean {
  const text = existsSync(targetPath) ? readFileSync(targetPath, "utf8") : ""
  if (text.includes(OPENCODE_ROUTING_NOTICE_MIGRATION_ID)) return false
  if (text.includes('"[opencode]"') || environment["OPENCODE_CONFIG_DIR"]?.trim()) return true
  if (existsSync(join(environment["XDG_CONFIG_HOME"] || join(homeDir, ".config"), "opencode"))) return true
  const root = join(targetPath, "..")
  return existsSync(root) && readdirSync(root).some((name) => /^migration-backup-.+-opencode-config$/.test(name))
}
