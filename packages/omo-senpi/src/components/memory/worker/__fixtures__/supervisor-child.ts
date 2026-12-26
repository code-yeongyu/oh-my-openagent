import { existsSync, watch } from "node:fs"
import { readFile } from "node:fs/promises"
import { createConnection } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { writeRunJsonAtomic } from "../run-artifacts"
import { waitForFilesystemState } from "../supervisor-test-signals"

const [mode, runDir] = process.argv.slice(2)
if (mode === undefined || runDir === undefined) throw new Error("mode and runDir are required")

// The tests parse a marker as soon as its name appears, so it must never be visible half written (#17791).
const writeMarker = (name: string, value: unknown): Promise<void> => writeRunJsonAtomic(join(runDir, name), value)

if (mode === "inspect") {
  const ledger = JSON.parse(await readFile(join(runDir, "ledger.json"), "utf8")) as Record<string, unknown>
  await writeMarker("child-observation.json", {
    pid: ledger.pid,
    processStart: ledger.processStart,
    childPid: ledger.childPid,
    childProcessStart: ledger.childProcessStart,
  })
  process.exit(23)
}

if (mode === "model-not-found") {
  console.error('Error: Model "extension-only/primary" not found. Use --list-models to see available models.')
  process.exit(1)
} else if (mode === "with-grandchild") {
  // Mirror the real reflection CLI: it owns tool/agent descendants, not just its own pid.
  const { spawn } = await import("node:child_process")
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => undefined, 60_000)"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  })
  grandchild.unref()
  await writeMarker("grandchild.json", { pid: grandchild.pid })
} else if (mode === "graceful" || mode === "with-stubborn-grandchild") {
  let terminating = false
  process.on("SIGTERM", () => {
    if (terminating) return
    terminating = true
    void writeMarker("child-terminated.json", { signal: "SIGTERM" }).then(() => process.exit(0))
  })
  if (mode === "with-stubborn-grandchild") {
    const { spawn } = await import("node:child_process")
    const grandchild = spawn(process.execPath, [fileURLToPath(import.meta.url), "stubborn-grandchild", runDir], {
      stdio: "ignore",
      windowsHide: true,
    })
    grandchild.unref()
    await writeMarker("grandchild.json", { pid: grandchild.pid })
  }
} else if (mode === "held-exit") {
  // Exits cleanly after SIGTERM, but only once the test writes `release-exit`, so the test can
  // move the clock between the deadline firing and the child closing.
  let terminating = false
  process.on("SIGTERM", () => {
    if (terminating) return
    terminating = true
    void writeMarker("child-terminated.json", { signal: "SIGTERM" }).then(async () => {
      await waitForFilesystemState(
        runDir,
        () => existsSync(join(runDir, "release-exit")) || undefined,
        60_000,
        "release",
      )
      process.exit(0)
    })
  })
} else if (mode === "stubborn") {
  process.on("SIGTERM", () => {
    void writeMarker("child-terminated.json", { signal: "SIGTERM" })
  })
} else if (mode === "stubborn-grandchild") {
  process.on("SIGTERM", () => undefined)
} else if (mode === "release-exit") {
  // Exits 23 on its own, before any deadline, once the test writes `release-exit`.
  const exitWhenReleased = () => {
    if (existsSync(join(runDir, "release-exit"))) process.exit(23)
  }
  watch(runDir, exitWhenReleased)
  exitWhenReleased()
}

const exitPort = Number(process.env.OMO_MEMORY_SUPERVISOR_EXIT_PORT)
if (mode !== "with-stubborn-grandchild" && Number.isInteger(exitPort)) {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: exitPort }, resolve)
    socket.once("error", reject)
  })
}
if (mode !== "stubborn-grandchild") await writeMarker("child-started.json", { pid: process.pid })
setInterval(() => undefined, 60_000)
