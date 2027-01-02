import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { pidAlive, probeUntil } from "./process-liveness.test-support"

/** Socket EOF and published outcomes precede process exit. Only terminal pids release a Windows cwd. */
export async function waitForRecordedRunProcesses(runDirs: readonly string[], deadline: number): Promise<void> {
  const known = new Map<number, string>()
  let pending: string[] = []
  const stopped = await probeUntil(
    async () => {
      for (const runDir of runDirs) {
        for (const [file, fields] of [
          ["ledger.json", { pid: "supervisor", childPid: "bootstrap" }],
          ["child-started.json", { pid: "worker" }],
          ["grandchild.json", { pid: "grandchild" }],
          ["guard.pid", { pid: "group guard" }],
          ["reader.pid", { pid: "containment reader" }],
        ] as const) {
          let record: Record<string, unknown>
          try {
            const value = JSON.parse(await readFile(join(runDir, file), "utf8"))
            record = typeof value === "number" ? { pid: value } : value
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
            throw error
          }
          for (const [field, role] of Object.entries(fields)) {
            const pid = record[field]
            if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
              known.set(pid, `${role} pid ${pid} in ${runDir}`)
            }
          }
        }
      }
      pending = [...known].filter(([pid]) => pidAlive(pid)).map(([, description]) => description)
      return pending.length === 0
    },
    Math.max(0, deadline - Date.now()),
  )
  if (!stopped) throw new Error(`processes still alive at cleanup deadline: ${pending.join("; ")}`)
}

export async function withTestCleanup<T>(body: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let result: T
  try {
    result = await body()
  } catch (bodyError) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([bodyError, cleanupError], "test body and cleanup failed", { cause: bodyError })
    }
    throw bodyError
  }
  await cleanup()
  return result
}
