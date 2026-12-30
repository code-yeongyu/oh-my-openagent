import { Database } from "bun:sqlite"
import { readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"

export const CANARIES = {
  accessToken: "CANARY-access-6f1e",
  refreshToken: "CANARY-refresh-91ad",
  privateKey: "CANARY-privkey",
  recoveryPhrase: "CANARY-phrase-b2d4",
  providerKey: "CANARY-provider-58e0",
  oauthToken: "CANARY-oauth-a7c9",
  socketSecret: "CANARY-socket-0d36",
  userCode: "CANARY-usercode-e4b1",
} as const

export const CANARY_VALUES: readonly string[] = Object.values(CANARIES)
// Planted by the driver in every free string field a caller supplies. Echoed to the caller who sent it, it is pinned by
// call below; it must never reach the console or a written file.
export const INPUT_CANARY = "CANARY-input-7b52"

/** Every place a canary is found in a value, by path; strings, keys, nested objects, arrays and errors are walked. */
export function canariesIn(
  value: unknown,
  path = "$",
  seen = new Set<unknown>(),
  canaries: readonly string[] = CANARY_VALUES,
): string[] {
  if (typeof value === "string")
    return canaries.filter((canary) => value.includes(canary)).map((canary) => `${path}: ${canary}`)
  if (typeof value !== "object" || value === null || seen.has(value)) return []
  seen.add(value)
  const own = value instanceof Error ? { message: value.message, stack: value.stack, cause: value.cause } : value
  return Object.entries(own).flatMap(([key, child]) => [
    ...canariesIn(key, `${path}[key]`, seen, canaries),
    ...canariesIn(child, `${path}.${key}`, seen, canaries),
  ])
}
// The gateway store is read column by column, not as bytes (design lane ruling): a caller's input may sit in exactly one
// place, the delivery payload of a send (deliveries.body, the store of record for a message that must be delivered);
// an asset canary sits nowhere. Its WAL and shared-memory files are read through the database, not searched as bytes.
export const GATEWAY_STORE = "gateway.sqlite"
export const INPUT_ALLOWED_IN_STORE = ["deliveries.body"] as const

export function storeColumnsHolding(path: string, canaries: readonly string[]): string[] {
  // Read-write, though it only reads: a read-only connection cannot create the WAL index (-shm) the writer removed on
  // close, so on macOS it fails with SQLITE_CANTOPEN; only SELECTs run below.
  const db = new Database(path)
  try {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    return tables.flatMap(({ name }) => {
      const rows = db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Record<string, unknown>[]
      const columns = new Set<string>()
      for (const row of rows)
        for (const [column, value] of Object.entries(row))
          if (
            canaries.some((canary) =>
              String(value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value).includes(canary),
            )
          )
            columns.add(`${name}.${column}`)
      return [...columns]
    })
  } finally {
    db.close()
  }
}

export const isStoreFile = (path: string) => /gateway\.sqlite(-wal|-shm)?$/.test(path)

export function filesUnder(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}
export const failing = (asset: string) => async (): Promise<never> => {
  throw new Error(`port failed while holding ${asset}`)
}
export const failingSync = (asset: string) => (): never => {
  throw new Error(`port failed while holding ${asset}`)
}

export function clearDirectories(directories: string[]): void {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
}
