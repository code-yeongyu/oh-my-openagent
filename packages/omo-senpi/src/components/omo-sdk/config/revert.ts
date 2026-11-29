import { dirname } from "node:path"

import { ok, type OmoResult, refused } from "../result"
import type { ConfigContext } from "."
import { isDesktopStore, notEditableHere, sha256, symlinkRefused, type EditReceipt } from "./edit"
import { type EditRecord, readEditRecord } from "./edit-record"
import { crossesSymlink, replaceFileDurably, underTargetLock } from "./edit-target"
import type { ConfigFiles } from "./files"

export type RevertResult = { readonly reverted: true; readonly sha256: string }

const changedSinceEdit = <T>(record: EditRecord, actual: string | null): OmoResult<T> =>
  refused(
    "changed_since_edit",
    "the file changed after the edit, so the revert would overwrite that change",
    "read the file's current state; edit it again instead of reverting",
    { expected_sha256: record.after_sha256, actual_sha256: actual },
  )

/** Steps 3 to 6, under the same lock the edit took: every check runs before the one write. */
function restore(files: ConfigFiles, record: EditRecord): OmoResult<RevertResult> {
  const stats = files.identity(record.target)
  if (stats?.isSymbolicLink === true) return symlinkRefused()
  if (stats === undefined || !stats.isFile) return changedSinceEdit(record, null)
  const actual = sha256(files.readBytes(record.target))
  if (stats.dev !== record.dev || stats.ino !== record.ino || actual !== record.after_sha256)
    return changedSinceEdit(record, actual)
  if (record.backup === null) {
    files.remove(record.target)
    if (files.identity(record.target) !== undefined) throw new Error("the revert left the file")
    return ok({ reverted: true, sha256: record.before_sha256 })
  }
  const backup = files.identity(record.backup)
  if (backup === undefined)
    return refused(
      "backup_missing",
      "the edit's backup is gone, so the file cannot be restored",
      "restore the file by hand from your own copy",
    )
  const bytes = backup.isFile ? files.readBytes(record.backup) : undefined
  if (bytes === undefined || sha256(bytes) !== record.before_sha256)
    return refused(
      "backup_mismatch",
      "the edit's backup no longer holds the file as it was before the edit",
      "restore the file by hand from your own copy",
    )
  replaceFileDurably(files, record.target, bytes, stats.mode)
  if (sha256(files.readBytes(record.target)) !== record.before_sha256)
    throw new Error("the revert did not restore the file")
  return ok({ reverted: true, sha256: record.before_sha256 })
}

export async function revertConfig(
  context: ConfigContext,
  receipt: EditReceipt | undefined,
): Promise<OmoResult<RevertResult>> {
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
  const { files } = context
  if (crossesSymlink(files, record.target, record.root)) return symlinkRefused()
  const target = { path: record.target, engine: record.file === "engine_global" || record.file === "engine_project" }
  if (files.identity(dirname(target.path)) === undefined) return changedSinceEdit(record, null)
  return underTargetLock(files, target, () => restore(files, record))
}
