// /doctor empty loose object check (#15918): a 0-byte file under `.git/objects/xx/` is a loose object whose
// write never completed. git reports it in `fsck`, and any command that needs it fails. The check only reads
// directory names and file sizes and never repairs on its own: moving an object is the person's decision.

import { readdir, stat } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import type { DoctorCheck } from "./doctor-checks"

const FANOUT_DIR = /^[0-9a-f]{2}$/
const OBJECT_REST = /^[0-9a-f]{38}$/
const LISTED_IDS = 10

export async function checkEmptyLooseObjects(repoDir: string): Promise<DoctorCheck> {
  const objectsDir = join(repoDir, ".git", "objects")
  const empty: string[] = []
  for (const fanout of (await readdir(objectsDir).catch(() => [])).filter((name) => FANOUT_DIR.test(name))) {
    for (const rest of (await readdir(join(objectsDir, fanout)).catch(() => [])).filter((name) =>
      OBJECT_REST.test(name),
    )) {
      const info = await stat(join(objectsDir, fanout, rest)).catch(() => undefined)
      if (info?.isFile() === true && info.size === 0) empty.push(`${fanout}${rest}`)
    }
  }
  if (empty.length === 0) return { name: "loose-objects", level: "ok", detail: "no empty loose objects" }
  const listed = empty.slice(0, LISTED_IDS).join(", ")
  const more = empty.length > LISTED_IDS ? ` and ${empty.length - LISTED_IDS} more` : ""
  return {
    name: "loose-objects",
    level: "warn",
    detail:
      `${empty.length} empty (0-byte) loose object(s) in ${objectsDir}: ${listed}${more}. ` +
      "Nothing was changed. To repair: back up the repository, confirm with `git fsck --full`, move each empty " +
      "file out of .git/objects into a quarantine directory (do not delete it), then run `git fsck --full` " +
      "again; an object it still reports as missing must be restored from a mirror or backup",
  }
}
