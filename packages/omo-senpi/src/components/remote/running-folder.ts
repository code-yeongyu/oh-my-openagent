import { realpath, stat } from "node:fs/promises"
import { errnoReason } from "../thread/worktree/failures"
import { remoteFailure } from "./codes"
import type { RemoteFailure } from "./types"

type Folder = { readonly path: string; readonly dev: bigint; readonly ino: bigint }

/**
 * Whether two paths lead to one folder. The file system decides, not the way they are written: a link, another letter case
 * or a network path can name the same one. A file system that numbers nothing answers 0; there the resolved paths decide.
 */
export async function sameFolder(a: Folder, b: Folder, resolved: (path: string) => Promise<string> = realpath) {
  if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino
  const [one, other] = await Promise.all([resolved(a.path), resolved(b.path)])
  return one === other
}

/**
 * Why a session that runs in `cwd` is not answered to a caller who names `workspace`: the engine keeps it where it runs,
 * so his first message would go there.
 */
export async function runsElsewhere(
  session: string,
  cwd: string,
  workspace: string,
): Promise<RemoteFailure | undefined> {
  const errnoOf = (error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : "unknown")
  const unusable = (reason: string, details = {}) =>
    remoteFailure(
      "invalid_arguments",
      `Folder ${workspace} cannot be used (${reason}).`,
      "Name a folder you can open.",
      {
        details: { reason, path: workspace, ...details },
      },
    )
  const elsewhere = remoteFailure(
    "invalid_arguments",
    `Session ${session} runs in another folder, ${cwd}; it stays there.`,
    "Call this again without workspace to use it where it runs, or close it first.",
    { details: { reason: "session_running_elsewhere", cwd } },
  )
  const look = async (path: string) => Object.assign(await stat(path, { bigint: true }), { path })
  try {
    const named = await look(workspace)
    if (!named.isDirectory()) return unusable("not_a_directory")
    // Its own folder can be gone while it runs. The one named exists, so it is another.
    const own = await look(cwd).catch((error: unknown) => {
      const reason = errnoReason(error) ?? "folder_unreadable"
      if (reason === "folder_missing" || reason === "not_a_directory") return elsewhere
      return remoteFailure(
        "invalid_arguments",
        `Session ${session} runs in ${cwd}, which cannot be read (${reason}), so nothing tells whether you named that folder.`,
        "Call this again without workspace to use it where it runs.",
        { details: { reason, path: cwd, errno: errnoOf(error) } },
      )
    })
    if ("kind" in own) return own
    return (await sameFolder(named, own)) ? undefined : elsewhere
  } catch (error) {
    return unusable(errnoReason(error) ?? "folder_unreadable", { errno: errnoOf(error) })
  }
}
