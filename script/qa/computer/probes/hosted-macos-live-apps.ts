import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { pidOf, run, until } from "./hosted-macos-live-host.ts"
import type { Fixture } from "./hosted-macos-live-questions.ts"

export async function startFixture(
  binary: string,
  scratch: string,
  extra: readonly string[] = [],
  name = "fixture",
): Promise<{ fixture: Fixture; frame: readonly number[]; kill: () => void }> {
  const stateFile = join(scratch, `${name}.state`)
  const readyFile = join(scratch, `${name}.ready`)
  const eventFile = join(scratch, `${name}.events`)
  const child = Bun.spawn([binary, "fixture", stateFile, readyFile, eventFile, ...extra], {
    stdout: "ignore",
    stderr: "ignore",
  })
  const ready = await until(
    () => run("/bin/cat", [readyFile]).stdout,
    (text) => text !== "",
    15_000,
  )
  if (ready === "") throw new Error("the fixture app wrote no ready file within 15 s")
  const parsed: unknown = JSON.parse(ready)
  const field = (key: string) => Number(typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, key) : NaN)
  const fixture = {
    pid: field("pid"),
    windowNumber: field("windowNumber"),
    x: field("x"),
    y: field("y"),
    stateFile,
    eventFile,
  }
  const rawFrame = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "frame") : undefined
  const frame = Array.isArray(rawFrame) ? rawFrame.map(Number) : []
  return { fixture, frame, kill: () => child.kill() }
}

export async function openTextEdit(scratch: string): Promise<number | null> {
  const document = join(scratch, "probe-note.txt")
  writeFileSync(document, "hosted macOS live probe\n")
  run("/usr/bin/open", ["-g", "-F", "-a", "TextEdit", document, "--args", "-ApplePersistenceIgnoreState", "YES"])
  return until(
    () => pidOf("TextEdit"),
    (pid) => pid !== null,
    15_000,
  )
}

