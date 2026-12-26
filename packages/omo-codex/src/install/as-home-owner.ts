import { existsSync, statSync } from "node:fs"
import { dirname } from "node:path"

/**
 * Runs `work` on a Codex home with the rights of the person it belongs to, also when the installer runs as the superuser
 * under sudo. The person is the owner of the folder that holds the Codex home. The superuser's own home and every other
 * user stay as they are.
 *
 * The rights change for the whole process. `work` must therefore be synchronous, and nothing else may be reading or
 * writing files meanwhile. When `work` turns out to go on afterwards, or the superuser's rights cannot be put back, the
 * process ends.
 */
export function asHomeOwner<T>(codexHome: string, work: () => T): T {
  if (process.getuid?.() !== 0) return work()
  const { uid, gid } = statSync(nearestFolder(dirname(codexHome)))
  if (uid === 0) return work()
  const identity = superuserIdentity(codexHome)
  let result: T
  try {
    identity.become(uid, gid)
    result = work()
    if (goesOn(result)) {
      // Its rest would run as the superuser once the rights are back.
      identity.restore()
      stop("work on a person's Codex home has to be synchronous")
    }
  } catch (error) {
    throw isRefusal(error) ? new Error(refusal(codexHome, uid), { cause: error }) : error
  } finally {
    identity.restore()
  }
  return result
}

/** A custom Codex home may lie in a folder that is only about to be created. */
function nearestFolder(path: string): string {
  return existsSync(path) || dirname(path) === path ? path : nearestFolder(dirname(path))
}

function superuserIdentity(codexHome: string) {
  const { getgroups, setgroups, getegid, setegid, geteuid, seteuid } = process
  if (!getgroups || !setgroups || !getegid || !setegid || !geteuid || !seteuid) {
    throw new Error(`This runtime cannot change ${codexHome} as the superuser. Run the command again without sudo.`)
  }
  const groups = getgroups()
  const gid = getegid()
  return {
    become(ownerUid: number, ownerGid: number): void {
      setgroups([ownerGid])
      setegid(ownerGid)
      seteuid(ownerUid)
      if (geteuid() !== ownerUid || getegid() !== ownerGid) throw new Error("the owner's rights were not taken on")
    },
    restore(): void {
      try {
        seteuid(0)
        setegid(gid)
        setgroups(groups)
        if (geteuid() === 0 && getegid() === gid) return
      } catch {
        // Ends below: nothing may go on with half of the rights.
      }
      stop("the superuser's rights could not be restored")
    },
  }
}

function goesOn(result: unknown): boolean {
  return typeof (result as { readonly then?: unknown } | null | undefined)?.then === "function"
}

function stop(reason: string): never {
  process.stderr.write(`omo: ${reason}; stopping here\n`)
  process.exit(1)
}

function isRefusal(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")
}

function refusal(codexHome: string, uid: number): string {
  return `${codexHome} holds something that its owner may not change, and it is not changed as the superuser either. Run "sudo chown -R ${uid} ${codexHome}", then run this command again without sudo.`
}
