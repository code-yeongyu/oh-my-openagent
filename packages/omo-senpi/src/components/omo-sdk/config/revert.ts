import { dirname } from "node:path"

import { ok, type OmoResult, refused } from "../result"
import type { ConfigContext } from "."
import { isDesktopStore, notEditableHere, sha256, symlinkRefused } from "./edit"
import { type EditRecord, readEditRecord } from "./edit-record"
import {
  crossesSymlink,
  editContext,
  type EditFiles,
  removeFileDurably,
  replaceFileDurably,
  underTargetLock,
} from "./edit-target"
import type { EditReceipt, RevertResult } from "./types"

const changedSinceEdit = <T>(record: EditRecord, actual: string | null): OmoResult<T> =>
  refused(
    "changed_since_edit",
    "the file changed after the edit, so the revert would overwrite that change",
    "read the file's current state; edit it again instead of reverting",
    { expected_sha256: record.after_sha256, actual_sha256: actual },
  )

/** Steps 3 to 6, under the same lock the edit took: every check runs before the one write. */
function restore(files: EditFiles, record: EditRecord): OmoResult<RevertResult> {
  const entry = files.entry(record.target)
  if (entry?.kind === "symlink") return symlinkRefused()
  if (entry === undefined || entry.kind !== "file") return changedSinceEdit(record, null)
  const actual = sha256(files.readBytes(record.target))
  if (entry.dev !== record.dev || entry.ino !== record.ino || actual !== record.after_sha256)
    return changedSinceEdit(record, actual)
  if (record.backup === null) {
    removeFileDurably(files, record.target)
    if (files.entry(record.target) !== undefined) throw new Error("the revert left the file")
    return ok({ reverted: true, sha256: record.before_sha256 })
  }
  const backup = files.entry(record.backup)
  if (backup === undefined)
    return refused(
      "backup_missing",
      "the edit's backup is gone, so the file cannot be restored",
      "restore the file by hand from your own copy",
    )
  const bytes = backup.kind === "file" ? files.readBytes(record.backup) : undefined
  if (bytes === undefined || sha256(bytes) !== record.before_sha256)
    return refused(
      "backup_mismatch",
      "the edit's backup no longer holds the file as it was before the edit",
      "restore the file by hand from your own copy",
    )
  replaceFileDurably(files, record.target, bytes, entry.mode)
  if (sha256(files.readBytes(record.target)) !== record.before_sha256)
    throw new Error("the revert did not restore the file")
  return ok({ reverted: true, sha256: record.before_sha256 })
}

export async function revertConfig(
  configContext: ConfigContext,
  receipt: EditReceipt | undefined,
): Promise<OmoResult<RevertResult>> {
  const context = editContext(configContext)
  const record = readEditRecord(context, receipt?.id)
  if (record === undefined || receipt === undefined)
    return refused(
      "receipt_not_found",
      "no edit record matches that receipt",
      "pass the receipt config.edit answered, unchanged",
    )
  if (
    receipt.file !== record.file ||
    receipt.before_sha256 !== record.before_sha256 ||
    receipt.after_sha256 !== record.after_sha256
  )
    return refused(
      "receipt_mismatch",
      "the receipt does not match the edit's record",
      "pass the receipt config.edit answered, unchanged",
    )
  if (isDesktopStore(context, record.file)) return notEditableHere()
  if (crossesSymlink(context.files, record.target, record.root)) return symlinkRefused()
  const target = { path: record.target, engine: record.file === "engine_global" || record.file === "engine_project" }
  if (context.files.entry(dirname(target.path)) === undefined) return changedSinceEdit(record, null)
  return underTargetLock(context.files, target, () => restore(context.files, record))
}
