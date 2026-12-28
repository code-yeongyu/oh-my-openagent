import type { EngineOutdated, ThreadToolResult } from "../contracts"
import type { DeliveryTarget } from "../gateway/transport"
import { senpiCalVerFields } from "../wake/engine-minimum"
import { targetSession } from "./internals"
import type { ThreadHostView } from "./ports"

function older(running: readonly number[], newest: readonly number[]): boolean {
  for (let index = 0; index < newest.length; index += 1) {
    const field = running[index] ?? 0
    const bound = newest[index] ?? 0
    if (field !== bound) return field < bound
  }
  return false
}

/**
 * Whether a thread's engine is known to be the installed one or newer: both versions senpi CalVer and the engine not
 * older. A mixed or unknown scheme is neither current nor outdated, so it answers false here and no claim elsewhere.
 */
export function engineCurrent(engine: string | undefined, installed: string | undefined): boolean {
  if (engine === undefined || installed === undefined) return false
  const running = senpiCalVerFields(engine)
  const newest = senpiCalVerFields(installed)
  return running !== undefined && newest !== undefined && !older(running, newest)
}

/**
 * #15901: the gap between the engine a thread runs and the newest engine installed on the device that holds it. Only two
 * senpi CalVer versions are compared (#14314), on `[year, month, day, post]`; a mixed or unknown scheme, or a gap in the
 * build epoch alone, makes no claim. `next_action` names both versions and the restart that closes the gap.
 */
export function engineOutdated(
  thread: string,
  engine: string | undefined,
  installed: string | undefined,
): (EngineOutdated & { readonly next_action: string }) | undefined {
  if (engine === undefined || installed === undefined) return undefined
  const running = senpiCalVerFields(engine)
  const newest = senpiCalVerFields(installed)
  if (running === undefined || newest === undefined || !older(running, newest)) return undefined
  return {
    engine_version: engine,
    installed_version: installed,
    next_action: `Thread ${thread} runs engine ${engine}, older than the ${installed} installed on its device; it moves to ${installed} only when it restarts: tool.thread_restart({ thread: "${thread}" }) in an eval cell restarts it there keeping its id, transcript and held messages (a thread in an interactive terminal is restarted by quitting and reopening omo there).`,
  }
}

/**
 * A send's answer with `engine_outdated` when its target is a thread on this device whose holder (as the view the send
 * resolved it in names it) runs an older engine than the one installed here. A delivery to another device claims nothing.
 */
export async function withTargetEngineOutdated(
  sent: ThreadToolResult,
  target: DeliveryTarget,
  current: ThreadHostView,
  installedVersion: (() => Promise<string | undefined>) | undefined,
): Promise<ThreadToolResult> {
  if (installedVersion === undefined || sent.kind !== "ok" || target.kind !== "local") return sent
  const engine = targetSession(current, target.thread_id)?.engine_version
  if (engine === undefined) return sent
  const gap = engineOutdated(target.thread_id, engine, await installedVersion())
  return gap === undefined ? sent : ({ ...sent, engine_outdated: gap } as ThreadToolResult)
}

/**
 * This device's `thread_list` rows with `engine_outdated` on each thread whose holder runs an older engine than the one
 * installed here. Called on this device's listing only, before other devices' rows join it: their listing names no
 * installed version, so no claim is made for them.
 */
export async function withEngineOutdated(
  listed: ThreadToolResult,
  installedVersion: (() => Promise<string | undefined>) | undefined,
): Promise<ThreadToolResult> {
  if (installedVersion === undefined || listed.kind !== "ok" || !("threads" in listed)) return listed
  if (!listed.threads.some((thread) => thread.engine_version !== undefined)) return listed
  const installed = await installedVersion()
  return {
    ...listed,
    threads: listed.threads.map((thread) => {
      const gap = engineOutdated(thread.thread, thread.engine_version, installed)
      return gap === undefined
        ? thread
        : {
            ...thread,
            engine_outdated: { engine_version: gap.engine_version, installed_version: gap.installed_version },
          }
    }),
  }
}
