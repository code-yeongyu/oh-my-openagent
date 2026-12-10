import { afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pairScript = join(repoRoot, ".github", "scripts", "ci-senpi-pair.sh")
const posixOnly = test.skipIf(process.platform === "win32")

const scratchDirs: string[] = []
const cleanupPids: number[] = []
const cleanupPgids: number[] = []

afterEach(() => {
  for (const pgid of cleanupPgids.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL")
    } catch {}
  }
  for (const pid of cleanupPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function isLivePid(pid: number): boolean {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
  if (result.status !== 0) return false
  const stat = result.stdout.trim()
  return stat !== "" && !stat.startsWith("Z")
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8").trim()
      if (content.length > 0) return content
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25))
  }
  throw new Error(`timed out waiting for ${path}`)
}

async function waitPidGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isLivePid(pid)) return
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25))
  }
}

function makeFakeBunDir(scriptBody: string): { root: string; binDir: string; runnerTemp: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-ci-senpi-pair-"))
  scratchDirs.push(root)
  const binDir = join(root, "bin")
  const runnerTemp = join(root, "runner-temp")
  mkdirSync(binDir, { recursive: true })
  mkdirSync(runnerTemp, { recursive: true })
  const fakeBun = join(binDir, "bun")
  writeFileSync(fakeBun, `#!/usr/bin/env bash\nset -euo pipefail\n${scriptBody}\n`)
  chmodSync(fakeBun, 0o755)
  return { root, binDir, runnerTemp }
}

function runPair(binDir: string, runnerTemp: string, extraEnv: Record<string, string> = {}) {
  const child = spawn("bash", [pairScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...extraEnv,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      RUNNER_TEMP: runnerTemp,
      CI_JUNIT_DIR: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (child.pid !== undefined) cleanupPids.push(child.pid)
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
    child.once("exit", (code, signal) => resolvePromise({ code, signal }))
  })
  return {
    child,
    exited,
    output: () => ({ stdout, stderr }),
  }
}

describe("ci-senpi-pair.sh signal handling and log flushing (#16367)", () => {
  posixOnly(
    "#given shard 1 is still running a test and shard 2 has already exited 0 #when SIGTERM arrives #then both shard logs and active test markers are flushed and no child survives",
    async () => {
      const { root, binDir, runnerTemp } = makeFakeBunDir(`
shard=""
for arg in "$@"; do
  case "$arg" in
    --shard=*) shard="\${arg#--shard=}" ;;
  esac
done
if [ "$shard" = "1/2" ]; then
  printf '%s\\n' "$$" > "$FAKE_SHARD1_PID"
  printf 'packages/omo-senpi/src/slow-case.test.ts:\\n'
  printf '(pass) fast setup [12.00ms]\\n'
  printf 'active-test-marker-shard-1\\n'
  printf 'ready\\n' > "$FAKE_SHARD1_READY"
  exec sleep 60
fi
if [ "$shard" = "2/2" ]; then
  printf 'packages/omo-senpi/src/shard2-ok.test.ts:\\n'
  printf '(pass) shard 2 completed [4.00ms]\\n'
  printf 'done\\n' > "$FAKE_SHARD2_DONE"
  exit 0
fi
exit 2
`)
      const shard1PidFile = join(root, "shard1.pid")
      const shard1ReadyFile = join(root, "shard1.ready")
      const shard2DoneFile = join(root, "shard2.done")
      const run = runPair(binDir, runnerTemp, {
        FAKE_SHARD1_PID: shard1PidFile,
        FAKE_SHARD1_READY: shard1ReadyFile,
        FAKE_SHARD2_DONE: shard2DoneFile,
      })

      const shard1Pid = Number(await waitForFile(shard1PidFile))
      cleanupPids.push(shard1Pid)
      await waitForFile(shard1ReadyFile)
      await waitForFile(shard2DoneFile)
      // Give shard 2 a moment to exit so it is already done when SIGTERM arrives (mirrors CI run 47776717726).
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))

      run.child.kill("SIGTERM")
      const result = await run.exited
      const { stdout, stderr } = run.output()
      await waitPidGone(shard1Pid)

      expect(stderr).toBe("")
      expect(result.code).toBe(143)
      expect(stdout).toContain("Senpi shards interrupted by SIGTERM")
      expect(stdout).toContain("Last file/group marker: packages/omo-senpi/src/slow-case.test.ts:")
      expect(stdout).toContain("active-test-marker-shard-1")
      expect(stdout).toContain("::group::Senpi shard 1/2 (running (interrupted by SIGTERM))")
      expect(stdout).toContain("::group::Senpi shard 2/2 (exit 0)")
      expect(stdout).toContain("(pass) shard 2 completed [4.00ms]")
      expect(stdout.match(/::group::Senpi shard 1\/2/g)).toHaveLength(1)
      expect(stdout.match(/::group::Senpi shard 2\/2/g)).toHaveLength(1)
      expect(isLivePid(shard1Pid)).toBe(false)
    },
    20_000,
  )

  posixOnly(
    "#given both shards are running #when SIGINT arrives #then both partial logs are flushed and both children are terminated",
    async () => {
      const { root, binDir, runnerTemp } = makeFakeBunDir(`
shard=""
for arg in "$@"; do
  case "$arg" in
    --shard=*) shard="\${arg#--shard=}" ;;
  esac
done
if [ "$shard" = "1/2" ]; then
  printf '%s\\n' "$$" > "$FAKE_SHARD1_PID"
  printf 'packages/omo-senpi/src/alpha.test.ts:\\n'
  printf 'alpha-in-flight\\n'
  printf 'ready\\n' > "$FAKE_SHARD1_READY"
  exec sleep 60
fi
if [ "$shard" = "2/2" ]; then
  printf '%s\\n' "$$" > "$FAKE_SHARD2_PID"
  printf 'packages/omo-senpi/src/beta.test.ts:\\n'
  printf 'beta-in-flight\\n'
  printf 'ready\\n' > "$FAKE_SHARD2_READY"
  exec sleep 60
fi
exit 2
`)
      const shard1PidFile = join(root, "shard1.pid")
      const shard2PidFile = join(root, "shard2.pid")
      const shard1ReadyFile = join(root, "shard1.ready")
      const shard2ReadyFile = join(root, "shard2.ready")
      const run = runPair(binDir, runnerTemp, {
        FAKE_SHARD1_PID: shard1PidFile,
        FAKE_SHARD2_PID: shard2PidFile,
        FAKE_SHARD1_READY: shard1ReadyFile,
        FAKE_SHARD2_READY: shard2ReadyFile,
      })

      const [shard1Pid, shard2Pid] = await Promise.all([
        waitForFile(shard1PidFile).then(Number),
        waitForFile(shard2PidFile).then(Number),
      ])
      cleanupPids.push(shard1Pid, shard2Pid)
      await Promise.all([waitForFile(shard1ReadyFile), waitForFile(shard2ReadyFile)])

      run.child.kill("SIGINT")
      const result = await run.exited
      const { stdout, stderr } = run.output()
      await Promise.all([waitPidGone(shard1Pid), waitPidGone(shard2Pid)])

      expect(stderr).toBe("")
      expect(result.code).toBe(130)
      expect(stdout).toContain("Senpi shards interrupted by SIGINT")
      expect(stdout).toContain("alpha-in-flight")
      expect(stdout).toContain("beta-in-flight")
      expect(isLivePid(shard1Pid)).toBe(false)
      expect(isLivePid(shard2Pid)).toBe(false)
    },
    20_000,
  )

  posixOnly(
    "#given both shards finish normally #when shard 2 fails #then both groups print once and the script exits non-zero",
    async () => {
      const { binDir, runnerTemp } = makeFakeBunDir(`
shard=""
for arg in "$@"; do
  case "$arg" in
    --shard=*) shard="\${arg#--shard=}" ;;
  esac
done
if [ "$shard" = "1/2" ]; then
  printf 'shard-1-passed\\n'
  exit 0
fi
if [ "$shard" = "2/2" ]; then
  printf 'shard-2-failed\\n'
  exit 1
fi
exit 2
`)
      const run = runPair(binDir, runnerTemp)
      const result = await run.exited
      const { stdout, stderr } = run.output()

      expect(stderr).toBe("")
      expect(result.code).toBe(1)
      expect(stdout).not.toContain("interrupted by SIG")
      expect(stdout).toContain("::group::Senpi shard 1/2 (exit 0)")
      expect(stdout).toContain("shard-1-passed")
      expect(stdout).toContain("::group::Senpi shard 2/2 (exit 1)")
      expect(stdout).toContain("shard-2-failed")
      expect(stdout).toContain("Senpi shards: 1/2 exit 0, 2/2 exit 1")
      expect(stdout.match(/::group::Senpi shard 1\/2/g)).toHaveLength(1)
      expect(stdout.match(/::group::Senpi shard 2\/2/g)).toHaveLength(1)
    },
    20_000,
  )

  posixOnly(
    "#given shard 1 spawns a detached build child and grandchild that ignore SIGTERM #when SIGTERM arrives #then the full detached tree is stopped before ci-senpi-pair.sh returns",
    async () => {
      const { root, binDir, runnerTemp } = makeFakeBunDir(`
shard=""
for arg in "$@"; do
  case "$arg" in
    --shard=*) shard="\${arg#--shard=}" ;;
  esac
done
if [ "$shard" = "1/2" ]; then
  printf 'packages/omo-senpi/plugin/scripts/build-extension.test.mjs:\\n'
  printf 'detached-build-running\\n'
  exec node "$FAKE_SHARD_SCRIPT" "$FAKE_SHARD1_PID" "$FAKE_DETACHED_SCRIPT" "$FAKE_DETACHED_PID" "$FAKE_GRANDCHILD_PID" "$FAKE_HEARTBEAT" "$FAKE_SHARD1_READY"
fi
if [ "$shard" = "2/2" ]; then
  printf 'shard-2-done\\n'
  printf 'done\\n' > "$FAKE_SHARD2_DONE"
  exit 0
fi
exit 2
`)
      const shardScript = join(root, "shard.cjs")
      const detachedScript = join(root, "detached.cjs")
      writeFileSync(
        detachedScript,
        `const fs = require("node:fs")
const { spawn } = require("node:child_process")
const [grandchildPidFile, heartbeatFile, readyFile] = process.argv.slice(2)
process.on("SIGTERM", () => {})
const grand = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], {
  stdio: "ignore",
})
fs.writeFileSync(grandchildPidFile, String(grand.pid) + "\\n")
fs.appendFileSync(heartbeatFile, "beat\\n")
setInterval(() => {
  try { fs.appendFileSync(heartbeatFile, "beat\\n") } catch {}
}, 25)
fs.writeFileSync(readyFile, "ready\\n")
`,
      )
      writeFileSync(
        shardScript,
        `const fs = require("node:fs")
const { spawn } = require("node:child_process")
const [shardPidFile, childScript, detachedPidFile, grandchildPidFile, heartbeatFile, readyFile] = process.argv.slice(2)
fs.writeFileSync(shardPidFile, String(process.pid) + "\\n")
const child = spawn(process.execPath, [childScript, grandchildPidFile, heartbeatFile, readyFile], {
  detached: true,
  stdio: "ignore",
})
fs.writeFileSync(detachedPidFile, String(child.pid) + "\\n")
setInterval(() => {}, 1000)
`,
      )
      const shard1PidFile = join(root, "shard1.pid")
      const detachedPidFile = join(root, "detached.pid")
      const grandchildPidFile = join(root, "grandchild.pid")
      const heartbeatFile = join(root, "heartbeat.log")
      const shard1ReadyFile = join(root, "shard1.ready")
      const shard2DoneFile = join(root, "shard2.done")

      const run = runPair(binDir, runnerTemp, {
        FAKE_SHARD_SCRIPT: shardScript,
        FAKE_DETACHED_SCRIPT: detachedScript,
        FAKE_SHARD1_PID: shard1PidFile,
        FAKE_DETACHED_PID: detachedPidFile,
        FAKE_GRANDCHILD_PID: grandchildPidFile,
        FAKE_HEARTBEAT: heartbeatFile,
        FAKE_SHARD1_READY: shard1ReadyFile,
        FAKE_SHARD2_DONE: shard2DoneFile,
      })

      const [shard1Pid, detachedPid, grandchildPid] = await Promise.all([
        waitForFile(shard1PidFile).then(Number),
        waitForFile(detachedPidFile).then(Number),
        waitForFile(grandchildPidFile).then(Number),
      ])
      cleanupPids.push(shard1Pid, detachedPid, grandchildPid)
      cleanupPgids.push(detachedPid)
      await Promise.all([waitForFile(shard1ReadyFile), waitForFile(shard2DoneFile)])
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))

      run.child.kill("SIGTERM")
      const result = await run.exited
      const { stdout, stderr } = run.output()
      const heartbeatsAtExit = readFileSync(heartbeatFile, "utf8")

      // Assert immediately after ci-senpi-pair.sh exits: descendants must already be stopped before returning.
      expect(stderr).toBe("")
      expect(result.code).toBe(143)
      expect(stdout).toContain("Senpi shards interrupted by SIGTERM")
      expect(stdout).toContain("detached-build-running")
      expect(isLivePid(shard1Pid)).toBe(false)
      expect(isLivePid(detachedPid)).toBe(false)
      expect(isLivePid(grandchildPid)).toBe(false)

      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))
      expect(readFileSync(heartbeatFile, "utf8")).toBe(heartbeatsAtExit)
    },
    20_000,
  )

  posixOnly(
    "#given both shards spawn detached descendants #when SIGINT arrives #then both detached descendants stop before ci-senpi-pair.sh returns",
    async () => {
      const { root, binDir, runnerTemp } = makeFakeBunDir(`
shard=""
for arg in "$@"; do
  case "$arg" in
    --shard=*) shard="\${arg#--shard=}" ;;
  esac
done
if [ "$shard" = "1/2" ]; then
  printf 'packages/omo-senpi/src/alpha.test.ts:\\n'
  printf 'alpha-detached\\n'
  exec node "$FAKE_SHARD_SCRIPT" "$FAKE_SHARD1_PID" "$FAKE_DETACHED_SCRIPT" "$FAKE_DETACHED1_PID" "$FAKE_HB1" "$FAKE_SHARD1_READY"
fi
if [ "$shard" = "2/2" ]; then
  printf 'packages/omo-senpi/src/beta.test.ts:\\n'
  printf 'beta-detached\\n'
  exec node "$FAKE_SHARD_SCRIPT" "$FAKE_SHARD2_PID" "$FAKE_DETACHED_SCRIPT" "$FAKE_DETACHED2_PID" "$FAKE_HB2" "$FAKE_SHARD2_READY"
fi
exit 2
`)
      const shardScript = join(root, "shard.cjs")
      const detachedScript = join(root, "detached.cjs")
      writeFileSync(
        detachedScript,
        `const fs = require("node:fs")
const [hbFile, readyFile] = process.argv.slice(2)
fs.appendFileSync(hbFile, "beat\\n")
setInterval(() => {
  try { fs.appendFileSync(hbFile, "beat\\n") } catch {}
}, 25)
fs.writeFileSync(readyFile, "ready\\n")
`,
      )
      writeFileSync(
        shardScript,
        `const fs = require("node:fs")
const { spawn } = require("node:child_process")
const [shardPidFile, childScript, pidFile, hbFile, readyFile] = process.argv.slice(2)
fs.writeFileSync(shardPidFile, String(process.pid) + "\\n")
const child = spawn(process.execPath, [childScript, hbFile, readyFile], {
  detached: true,
  stdio: "ignore",
})
fs.writeFileSync(pidFile, String(child.pid) + "\\n")
setInterval(() => {}, 1000)
`,
      )
      const shard1PidFile = join(root, "shard1.pid")
      const shard2PidFile = join(root, "shard2.pid")
      const detached1PidFile = join(root, "detached1.pid")
      const detached2PidFile = join(root, "detached2.pid")
      const hb1File = join(root, "hb1.log")
      const hb2File = join(root, "hb2.log")
      const shard1ReadyFile = join(root, "shard1.ready")
      const shard2ReadyFile = join(root, "shard2.ready")

      const run = runPair(binDir, runnerTemp, {
        FAKE_SHARD_SCRIPT: shardScript,
        FAKE_DETACHED_SCRIPT: detachedScript,
        FAKE_SHARD1_PID: shard1PidFile,
        FAKE_SHARD2_PID: shard2PidFile,
        FAKE_DETACHED1_PID: detached1PidFile,
        FAKE_DETACHED2_PID: detached2PidFile,
        FAKE_HB1: hb1File,
        FAKE_HB2: hb2File,
        FAKE_SHARD1_READY: shard1ReadyFile,
        FAKE_SHARD2_READY: shard2ReadyFile,
      })

      const [shard1Pid, shard2Pid, detached1Pid, detached2Pid] = await Promise.all([
        waitForFile(shard1PidFile).then(Number),
        waitForFile(shard2PidFile).then(Number),
        waitForFile(detached1PidFile).then(Number),
        waitForFile(detached2PidFile).then(Number),
      ])
      cleanupPids.push(shard1Pid, shard2Pid, detached1Pid, detached2Pid)
      cleanupPgids.push(detached1Pid, detached2Pid)
      await Promise.all([waitForFile(shard1ReadyFile), waitForFile(shard2ReadyFile)])

      run.child.kill("SIGINT")
      const result = await run.exited
      const { stdout, stderr } = run.output()
      const hb1AtExit = readFileSync(hb1File, "utf8")
      const hb2AtExit = readFileSync(hb2File, "utf8")

      expect(stderr).toBe("")
      expect(result.code).toBe(130)
      expect(stdout).toContain("Senpi shards interrupted by SIGINT")
      expect(stdout).toContain("alpha-detached")
      expect(stdout).toContain("beta-detached")
      expect(isLivePid(shard1Pid)).toBe(false)
      expect(isLivePid(shard2Pid)).toBe(false)
      expect(isLivePid(detached1Pid)).toBe(false)
      expect(isLivePid(detached2Pid)).toBe(false)

      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))
      expect(readFileSync(hb1File, "utf8")).toBe(hb1AtExit)
      expect(readFileSync(hb2File, "utf8")).toBe(hb2AtExit)
    },
    20_000,
  )
})
