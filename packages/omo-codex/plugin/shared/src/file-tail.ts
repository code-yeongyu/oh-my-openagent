import { closeSync, fstatSync, openSync, readSync } from "node:fs"

/** Reads only the end of a file: a session transcript can reach hundreds of megabytes, more than a hook can load in its timeout. */
export function readFileTail(filePath: string, maxBytes: number): string {
  const descriptor = openSync(filePath, "r")
  try {
    const { size } = fstatSync(descriptor)
    const tail = Buffer.alloc(Math.max(0, Math.min(size, maxBytes)))
    const start = size - tail.byteLength
    let filled = 0
    // Network and FUSE file systems can return fewer bytes than asked; stopping there would drop the newest records.
    while (filled < tail.byteLength) {
      const bytesRead = readSync(descriptor, tail, filled, tail.byteLength - filled, start + filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return tail.toString("utf8", 0, filled)
  } finally {
    closeSync(descriptor)
  }
}
