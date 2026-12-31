import { join } from "node:path"
import { mkdir } from "@oh-my-opencode/memory-core/fs"

import { isRecord } from "../wiring-context"
import type { ReflectionLiveSession } from "./completion-contracts"
import { confirmNotice } from "./retained-confirmation"
import type { Notice } from "./retained-notice"
import { noticeError, retainedSnapshot } from "./retained-snapshot"
import { noticeState, reportNoticeFailure } from "./retained-state"

interface Receipt {
  version: string
  delivery: Notice["delivery"]
}

function isReceipt(value: unknown): value is Receipt {
  return (
    isRecord(value) &&
    typeof value.version === "string" &&
    isRecord(value.delivery) &&
    value.delivery.status === "consumed"
  )
}

export async function deliverCopyNotice(
  live: ReflectionLiveSession,
  notice: Notice,
  folder?: string,
  recovered = false,
  problem?: string,
) {
  const session = live.retainedSession
  if (!session) return
  if (!folder) return confirmNotice(live, notice)
  const context = live.identityContext
  if (!context) return
  const snapshot = await retainedSnapshot(folder, context.identityPaths.repo, problem)
  const { version, errors } = snapshot
  const state = noticeState(folder, version, errors)
  const prior = await state.read("notified.json", isReceipt)
  if (prior?.version === version) return prior.delivery
  if (recovered && !snapshot.changed && !errors.length && (!prior || !snapshot.files)) return
  try {
    await mkdir(state.control, { recursive: true, mode: 0o700 })
    return await session.withClaim(join(state.control, "notice.lock"), notice.runId, async () => {
      // A competing session may have completed delivery since the scan.
      const receipt = await state.read("notified.json", isReceipt)
      if (receipt?.version === version) return receipt.delivery
      const proof = await confirmNotice(live, notice, state)
      if (!proof) return
      const before = errors.length
      await state.write("notified.json", { version, delivery: proof })
      if (errors.length > before && before === 0)
        await reportNoticeFailure(live, notice.runId, errors[before] ?? folder, state)
      return proof
    })
  } catch (error) {
    await reportNoticeFailure(live, notice.runId, noticeError(folder, error), state)
    return undefined
  }
}

export async function scanRetainedCopies(
  live: ReflectionLiveSession,
  root: string,
  runs: string[],
  problems: ReadonlyMap<string, string>,
) {
  const context = live.identityContext
  if (!context) return
  for (const runId of runs) {
    if (!live.retainedSession?.current()) break
    const folder = join(root, runId)
    try {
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
        problems.get(runId),
      )
    } catch (error) {
      await reportNoticeFailure(live, runId, noticeError(folder, error))
    }
  }
}
