import type { Op } from "./ops"
import { releasedIds } from "./picture"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { mkdir, readFile, rename, rm, writeFile } from "../fs/resilient"
import { syncJournalDirectory } from "../journal/fsync"

type WarnSink = (message: string, detail?: unknown) => void
interface Store {
  readonly noticesDir: string
  readonly onWarn?: WarnSink
}
export const EPISODES_FILENAME = "agreement-episodes.json"

async function readOptional(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((key) => typeof key === "string")
}

async function importReleased(options: Store, sent: Set<string>) {
  // Both releases announced IDs only. They identify the episode before the first clear.
  const prior = await readOptional(join(options.noticesDir, "agreements-flagged.json"))
  if (prior === undefined) return
  if (
    !prior ||
    typeof prior !== "object" ||
    !("version" in prior) ||
    prior.version !== 1 ||
    !("announced" in prior) ||
    !strings(prior.announced)
  )
    throw new Error("Invalid released agreement watermark")
  for (const id of prior.announced) sent.add(JSON.stringify([id, []]))
}

/** Read and publish under the device notice lock. Keep all previously delivered episode keys. */
export async function readEpisodes(options: Store, ops: readonly Op[] = []) {
  const path = join(options.noticesDir, EPISODES_FILENAME)
  let prior: string[] | undefined
  try {
    const data = await readOptional(path)
    if (data !== undefined && !strings(data)) throw new SyntaxError("Invalid agreement episodes")
    prior = data
  } catch (error) {
    if (!(error instanceof Error && error.name === "SyntaxError")) throw error
    const damaged = path + ".damaged-" + randomUUID()
    await rename(path, damaged)
    await syncJournalDirectory(options.noticesDir)
    options.onWarn?.("Damaged agreement episode record saved", damaged)
  }
  const sent = new Set(prior)
  const oldSize = sent.size
  await importReleased(options, sent).catch((error) =>
    options.onWarn?.("[memory] Cannot read released agreements watermark", error),
  )
  // Released watermarks distinguish only the first row their reader accepted.
  const aliases = releasedIds(ops)
  const matched = new Set<string>()
  const flag = (id: string) => JSON.stringify([id, []])
  for (const [current, id] of aliases) if (sent.has(flag(current))) matched.add(id)
  for (const [current, id] of aliases) {
    if (matched.has(id)) continue
    matched.add(id)
    if (sent.has(flag(id))) sent.add(flag(current))
  }
  return { sent, changed: prior === undefined || oldSize !== sent.size }
}

export async function publishEpisodes({ noticesDir, onWarn }: Store, sent: ReadonlySet<string>): Promise<void> {
  const watermark = [...sent]
  await mkdir(noticesDir, { recursive: true, mode: 0o700 })
  const target = join(noticesDir, EPISODES_FILENAME)
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporary, `${JSON.stringify(watermark)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
      flush: true,
    })
    await rename(temporary, target)
  } catch (error) {
    // Cleanup is best-effort: a failing rm must not replace the original write/rename error, but its
    // own failure is reported (#11353) before the original error propagates.
    await rm(temporary, { force: true }).catch((cleanupError: unknown) => {
      const detail = cleanupError instanceof Error && "code" in cleanupError ? cleanupError.code : cleanupError
      onWarn?.("[memory] Agreements watermark temporary-file cleanup failed:", detail)
    })
    throw error
  }
  try {
    await syncJournalDirectory(noticesDir)
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error
    // Rename already consumed this notice. A durability failure must not discard its announcement.
    onWarn?.("[memory] Published agreements watermark directory sync failed:", error.code)
  }
}
