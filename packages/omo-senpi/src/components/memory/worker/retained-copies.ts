import { basename, dirname, join } from "node:path"

import { appendFile, existsSync, lstat, mkdir, readFile, readdir } from "@oh-my-opencode/memory-core/fs"

import type { ReflectionLiveSession } from "./completion-contracts"
import { confirmNotice } from "./retained-confirmation"
import type { Notice } from "./retained-notice"
import { readRunJson, writeRunJsonAtomic } from "./run-artifacts"

// The index is only a shortcut. Per-run receipts survive a lost index, failed
// append or interrupted migration from versions that only wrote notified.json.
async function remember(root: string, names: string[], live: ReflectionLiveSession) {
  if (!names.length) return
  await appendFile(join(root, "+notified"), "\n" + names.map((name) => JSON.stringify(name)).join("\n") + "\n", {
    mode: 0o600,
  }).catch((error) => {
    live.logger?.warn("Could not update retained notice index", { error: String(error) })
  })
}

export async function deliverCopyNotice(
  live: ReflectionLiveSession,
  notice: Notice,
  folder?: string,
  recovered = false,
) {
  const session = live.retainedSession
  if (!session) return
  if (!folder) return confirmNotice(live, notice)
  const context = live.identityContext
  if (!context) return
  const { changed, errors, control } = await checkRun(folder, context.identityPaths.repo)
  if (recovered && !changed && !errors.length) return
  const receipt = join(control, "notified.json")
  return session.withClaim(join(control, "notice.lock"), notice.runId, async () => {
    if (existsSync(receipt)) return readRunJson<Notice["delivery"]>(receipt)
    const proof = await confirmNotice(live, errors.length ? { ...notice, retainedErrors: errors } : notice, control)
    if (!proof) return
    await writeRunJsonAtomic(receipt, proof)
    if (notice.retainedFolder) await remember(dirname(notice.retainedFolder), [basename(notice.retainedFolder)], live)
    return proof
  })
}

function describe(path: string, error: unknown) {
  const reason = error instanceof Error && "code" in error ? String(error.code) : String(error)
  const source = error instanceof Error && "path" in error && typeof error.path === "string" ? error.path : path
  return source + " (" + reason + ")"
}

async function differs(saved: string, current: string | undefined, errors: string[]): Promise<boolean> {
  let changed = false
  for (const entry of await readdir(saved, { withFileTypes: true })) {
    const copy = join(saved, entry.name)
    const path = current && join(current, entry.name)
    try {
      const stat = path
        ? await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error
            return undefined
          })
        : undefined
      if (entry.isDirectory()) {
        // Inspect saved descendants even after a move removed their parent. Never follow a new symlink.
        if (await differs(copy, stat?.isDirectory() ? path : undefined, errors)) changed = true
      } else if (entry.isFile()) {
        const body = await readFile(copy)
        if (!path || !stat?.isFile() || !body.equals(await readFile(path))) changed = true
      }
    } catch (error) {
      errors.push(describe(copy, error))
    }
  }
  return changed
}

async function checkRun(folder: string, repo: string) {
  const errors: string[] = []
  let changed = false
  let control = folder
  try {
    for (const attempt of await readdir(folder, { withFileTypes: true })) {
      if (!attempt.isDirectory()) continue
      const saved = join(folder, attempt.name)
      try {
        if (await differs(saved, repo, errors)) changed = true
      } catch (error) {
        errors.push(describe(saved, error))
      }
    }
  } catch (error) {
    // The run itself may be inaccessible. Keep the claim and receipt outside it.
    errors.push(describe(folder, error))
    control = join(dirname(dirname(folder)), "omo-notice-errors", basename(folder))
    await mkdir(control, { recursive: true, mode: 0o700 })
  }
  return { changed, errors, control }
}

export async function scanRetainedCopies(live: ReflectionLiveSession, root: string, runs: string[]) {
  const context = live.identityContext
  if (!context) return
  const legacy: string[] = []
  for (const runId of runs) {
    if (!live.retainedSession?.current()) break
    const folder = join(root, runId)
    try {
      if (existsSync(join(folder, "notified.json"))) {
        legacy.push(runId)
        continue
      }
      await deliverCopyNotice(
        live,
        {
          identity: context.identity,
          runId,
          retainedFolder: folder,
          delivery: { status: "consumed", sessionId: live.sessionId, consumedAt: new Date().toISOString() },
        },
        folder,
        true,
      )
    } catch (error) {
      live.logger?.warn("Could not deliver retained copy notice", { folder, error: String(error) })
    }
  }
  await remember(root, legacy, live)
}
