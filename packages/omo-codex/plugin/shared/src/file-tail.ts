import { closeSync, fstatSync, openSync, readSync } from "node:fs"

/** Reads only the end of a file: a session transcript can reach hundreds of megabytes, more than a hook can load in its timeout. */
export function readFileTail(filePath: string, maxBytes: number): string {
  const descriptor = openSync(filePath, "r")
  try {
    const { size } = fstatSync(descriptor)
    const tail = Buffer.alloc(Math.min(size, maxBytes))
    const bytesRead = readSync(descriptor, tail, 0, tail.byteLength, size - tail.byteLength)
    return tail.toString("utf8", 0, bytesRead)
  } finally {
    closeSync(descriptor)
  }
}
