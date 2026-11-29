// The engine side of an ownership decision (#14491): counting the memory files a "use" uploads, writing the notice,
// and consuming a decision. Kept apart from ownership-decision.ts so the omo SDK's sync.ownership call, which reads
// notices and records decisions, never pulls the working-tree reader.

import { join } from "node:path"

import { readJson, removeAtomic, writeJson } from "./atomic"
import {
  DECISION_FILE,
  type OwnershipChoice,
  type OwnershipDecision,
  UNDECIDED_FILE,
  type UndecidedNotice,
} from "./ownership-decision"
import { itemPathsOnDisk } from "./working-tree"

export async function ownedFileCount(root: string): Promise<number> {
  return [...(await itemPathsOnDisk(root)).byKey.values()].filter((path) => path !== null).length
}

/** The notice changes only when what it tells the person does: a cycle that finds the same account and count rewrites nothing (#15425). */
export async function writeUndecided(gitDir: string, root: string, account: string, now: number): Promise<void> {
  const path = join(gitDir, UNDECIDED_FILE)
  const files = await ownedFileCount(root)
  const shown = await readJson<UndecidedNotice | null>(path, null)
  if (shown?.account === account && shown.files === files) return
  const notice: UndecidedNotice = { account, files, at: now }
  await writeJson(path, notice)
}

/**
 * The decision the engine may apply now for `account`, consumed: a decision naming another account is dropped, and a
 * "use" whose confirmed count no longer matches the files on disk is dropped (the person must see the new count).
 */
export async function takeDecision(gitDir: string, root: string, account: string): Promise<OwnershipChoice | null> {
  const record = await readJson<OwnershipDecision | null>(join(gitDir, DECISION_FILE), null)
  if (record === null) return null
  await removeAtomic(join(gitDir, DECISION_FILE))
  if (record.account !== account) return null
  if (record.decision === "use" && record.files !== (await ownedFileCount(root))) return null
  return record.decision
}

/** The journal is no longer waiting for the person: its notice and any decision recorded against it go (review r7 L1). */
export async function settleOwnership(gitDir: string): Promise<void> {
  await removeAtomic(join(gitDir, UNDECIDED_FILE))
  await removeAtomic(join(gitDir, DECISION_FILE))
}
