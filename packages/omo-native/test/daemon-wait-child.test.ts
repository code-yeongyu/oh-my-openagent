import { expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// Use the installed layout so the real SDK port resolves and starts the child.
// The fuse leaves a receipt if the launcher ever fails to end the call itself.
function stalledEngine(root: string) {
  cpSync(join(import.meta.dir, "../bin/lib"), join(root, "bin/lib"), { recursive: true })
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", version: "1.0.0" }))
  const engine = join(root, "node_modules/@code-yeongyu/senpi")
  const bundle = join(engine, "dist/bundle")
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(engine, ".omo-engine-prepared"), "1.0.0")
  writeFileSync(
    join(engine, "package.json"),
    JSON.stringify({ type: "module", exports: { "./runtime-manifest.json": "./dist/bundle/runtime-manifest.json" } }),
  )
  writeFileSync(join(bundle, "runtime-manifest.json"), "{}")
  writeFileSync(
    join(bundle, "cli.js"),
    `import { renameSync, writeFileSync } from "node:fs"
     process.on("SIGTERM", () => {})
     writeFileSync(process.env.PROBE_PID + ".pending", String(process.pid))
     renameSync(process.env.PROBE_PID + ".pending", process.env.PROBE_PID)
     setTimeout(() => {
       writeFileSync(process.env.PROBE_FUSE, "launcher did not end inventory")
       process.kill(process.pid, "SIGKILL")
     }, 3000)`,
  )
}

for (const reason of ["timeout", "cancelled"]) {
  test(`#given inventory ignoring TERM #when ${reason} #then the SDK reaps the child before returning`, async () => {
    const home = mkdtempSync(join(tmpdir(), "daemon-wait-"))
    try {
      stalledEngine(home)
      const env = { HOME: home, PROBE_PID: join(home, "pid"), PROBE_FUSE: join(home, "fuse") }
      const { daemonCore } = await import(pathToFileURL(join(home, "bin/lib/sdk-daemon.js")).href)
      const daemon = await daemonCore({ home, env, agentDir: join(home, "agent") })

      const cancel = new AbortController()
      const watcher =
        reason === "cancelled"
          ? watch(home, () => {
              if (existsSync(env.PROBE_PID)) cancel.abort()
            })
          : undefined
      const answer = await daemon
        .stopAll({ wait: true, force: true, deadline_ms: 1000 }, { signal: cancel.signal })
        .finally(() => watcher?.close())

      const pid = Number(readFileSync(env.PROBE_PID, "utf8"))
      expect(existsSync(env.PROBE_FUSE)).toBe(false)
      expect(answer).toMatchObject({ kind: "error", error: { code: reason } })
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
}
