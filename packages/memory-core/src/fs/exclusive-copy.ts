import { constants, copyFile, link, open, readFile, writeHandleAll, type BigIntStats } from "./resilient"

const unsupported = new Set(["EACCES", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"])

export function cannotLink(error: unknown) {
  return error instanceof Error && "code" in error && unsupported.has(String(error.code))
}

export async function linkOrCopy(source: string, target: string, remember?: (info: BigIntStats) => Promise<void>) {
  try {
    await link(source, target)
    return "linked"
  } catch (error) {
    if (!cannotLink(error)) throw error
    if (remember) {
      const handle = await open(target, "wx", 0o600)
      try {
        await remember(await handle.stat({ bigint: true }))
        await writeHandleAll(handle, await readFile(source))
        await handle.sync()
      } finally {
        await handle.close()
      }
    } else await copyFile(source, target, constants.COPYFILE_EXCL)
    return "copied"
  }
}
