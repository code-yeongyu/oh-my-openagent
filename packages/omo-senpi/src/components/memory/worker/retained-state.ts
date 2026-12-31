import { createHash } from "node:crypto"
import { basename, dirname, join } from "node:path"

import { existsSync, mkdir } from "@oh-my-opencode/memory-core/fs"
import type { ReflectionLiveSession } from "./completion-contracts"
import { confirmNotice } from "./retained-confirmation"
import { readRunJson, writeRunJsonAtomic } from "./run-artifacts"
import { noticeError } from "./retained-snapshot"

function controlFor(folder: string) {
  return join(dirname(dirname(folder)), "omo-notice-state", basename(folder))
}

export async function reportNoticeFailure(
  live: ReflectionLiveSession,
  runId: string,
  message: string,
  saved?: NoticeState,
) {
  const context = live.identityContext
  if (!context || context.oneShot) return
  const id = createHash("sha256")
    .update(JSON.stringify([runId, message, saved?.version]))
    .digest("hex")
  const root = join(context.identityPaths.reflection, "notice-warnings", id)
  const marker = join(root, "reported.json")
  const where = saved ? " Check the saved copies in " + saved.folder : ""
  const warning = "Could not finish the memory notice for " + runId + ". " + message + where
  const session = live.retainedSession
  try {
    if (!session?.current() || existsSync(marker)) return
    await mkdir(root, { recursive: true, mode: 0o700 })
    const key = "warning-" + id
    await session.withClaim(join(root, "notice.lock"), key, async () => {
      if (!session.current() || existsSync(marker)) return
      if (live.ui) live.ui.notify(warning, "warning")
      else {
        const proof = await confirmNotice(
          live,
          {
            runId: key,
            identity: context.identity,
            retainedWarning: warning,
            delivery: { status: "consumed", sessionId: live.sessionId, consumedAt: new Date().toISOString() },
          },
          noticeState(root, id, []),
        )
        if (!proof) return
      }
      await writeRunJsonAtomic(marker, { sessionId: live.sessionId })
    })
  } catch (error) {
    live.logger?.warn("Could not record memory warning", { runId, message, error: String(error) })
  }
}

// Only the kept tree determines the version. The sibling holds the claim and
// can record proof even if the editor made the kept directory read-only.
export function noticeState(folder: string, version: string, errors: string[]) {
  const control = controlFor(folder)
  const unreadable = new Set<string>()
  return {
    version,
    errors,
    folder,
    control,
    async read<T extends { version: string }>(
      name: string,
      valid: (value: unknown) => value is T,
    ): Promise<T | undefined> {
      let stale: T | undefined
      for (const base of [control, folder]) {
        const path = join(base, name)
        try {
          const value = await readRunJson<unknown>(path)
          if (valid(value)) {
            if (value.version === version) return value
            stale = value
            continue
          }
          errors.push(path + " (invalid notice record)")
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
          if (base === folder && !(error instanceof SyntaxError)) unreadable.add(name)
          errors.push(noticeError(path, error))
        }
      }
      return stale
    },
    async write(name: string, value: unknown) {
      if (unreadable.has(name)) return writeRunJsonAtomic(join(control, name), value)
      const path = join(folder, name)
      try {
        await writeRunJsonAtomic(path, value)
      } catch (error) {
        errors.push(noticeError(path, error))
        await writeRunJsonAtomic(join(control, name), value)
      }
    },
  }
}
export type NoticeState = ReturnType<typeof noticeState>
