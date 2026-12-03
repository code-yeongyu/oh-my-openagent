import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { resolveAgentHome } from "../../agent-home/resolve-agent-home"
import type { HolderMemory, RemoteSessionRow } from "./ports"

const VERSION = 1

const kept = (row: RemoteSessionRow): RemoteSessionRow => ({
  device: row.device,
  session_id: row.session_id,
  ...(row.durable_id === undefined ? {} : { durable_id: row.durable_id }),
  title: row.title,
  project: row.project,
  path: row.path,
  state: row.state,
  updated_ms: row.updated_ms,
})

const isRow = (value: unknown): value is RemoteSessionRow => {
  if (typeof value !== "object" || value === null) return false
  const row = value as Record<string, unknown>
  return (
    typeof row["device"] === "string" &&
    typeof row["session_id"] === "string" &&
    (row["durable_id"] === undefined || typeof row["durable_id"] === "string") &&
    typeof row["title"] === "string" &&
    typeof row["project"] === "string" &&
    typeof row["path"] === "string" &&
    typeof row["state"] === "string" &&
    typeof row["updated_ms"] === "number"
  )
}

/**
 * The last-listed rows in one file under the agent dir (#15277), shared by every process on it: written whole through a
 * temp file and a rename, so a reader sees one save or the one before it. A file that is missing, from another version or
 * not JSON loads as nothing; a save that cannot be written leaves the previous file and is logged, because the memory
 * only narrows what a session file may answer and never decides a delivery on its own.
 */
export function fileHolderMemory(file: string, log?: (line: string) => void): HolderMemory {
  return {
    load: async () => {
      let text: string
      try {
        text = readFileSync(file, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          log?.(`thread holder memory unreadable: ${String(error)}`)
        return []
      }
      try {
        const parsed = JSON.parse(text) as { version?: unknown; rows?: unknown }
        return parsed.version === VERSION && Array.isArray(parsed.rows) ? parsed.rows.filter(isRow).map(kept) : []
      } catch {
        log?.("thread holder memory is not JSON; starting empty")
        return []
      }
    },
    save: (rows) => {
      const temp = `${file}.${process.pid}.tmp`
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(temp, JSON.stringify({ version: VERSION, rows: rows.map(kept) }), { mode: 0o600 })
        renameSync(temp, file)
      } catch (error) {
        log?.(`thread holder memory not saved: ${String(error)}`)
      }
    },
  }
}

export const holderMemoryFile = (agentDir: string): string => join(agentDir, "thread", "last-holders.json")

export const agentHolderMemory = (
  env: Readonly<Record<string, string | undefined>>,
  log?: (line: string) => void,
): HolderMemory => fileHolderMemory(holderMemoryFile(resolveAgentHome({ env })), log)
