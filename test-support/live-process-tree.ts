import { execFileSync } from "node:child_process"

export type ProcessEntry = { readonly pid: number; readonly ppid: number; readonly command: string }

/** The live processes in `roots` and everything below them. Take it before a stop: an orphan leaves the tree. */
export function processTree(roots: readonly number[]): ProcessEntry[] {
  if (process.platform === "win32" || roots.length === 0) return []
  const all = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .flatMap((line): ProcessEntry[] => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      return match === null ? [] : [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? "" }]
    })
  const wanted = new Set(roots)
  for (let size = -1; size !== wanted.size;) {
    size = wanted.size
    for (const entry of all) if (wanted.has(entry.ppid)) wanted.add(entry.pid)
  }
  return all.filter((entry) => wanted.has(entry.pid))
}
