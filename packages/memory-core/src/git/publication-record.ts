import { open, stat, writeFile } from "../fs/resilient"

export async function sync(path: string, inherit?: string) {
  const file = await open(path, "r+")
  try {
    // A same-size edit may arrive after read-tree. Keep Git checking entries
    // from the original index timestamp second, even on a coarse filesystem.
    if (inherit) {
      const seconds = Math.floor((await stat(inherit)).mtimeMs / 1000)
      await file.utimes(seconds, seconds)
    }
    await file.sync()
  } finally {
    await file.close()
  }
}

export async function prepareRecord(temporary: string, record: unknown, written?: () => void | Promise<void>) {
  await writeFile(temporary, JSON.stringify(record), { flag: "wx" })
  await written?.()
  await sync(temporary)
}
