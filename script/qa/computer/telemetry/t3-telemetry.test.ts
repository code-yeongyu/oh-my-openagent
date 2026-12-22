import { expect, test } from "bun:test"

const root = new URL("../../../../", import.meta.url).pathname.replace(/\/$/, "")
const driver = `${root}/script/qa/computer/telemetry/t3-telemetry.ts`
const DRIVER_TIMEOUT_MS = 600_000

async function runDriver(...args: string[]) {
  const proc = Bun.spawn([process.execPath, "--no-install", driver, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, RUSTUP_AUTO_INSTALL: "0" },
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { status: await proc.exited, stdout, stderr }
}

test(
  "the real engine writes bounded telemetry, one lease_end per ended lease, and one on close and EOF",
  async () => {
    const result = await runDriver()
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain("T3_TELEMETRY_PASS lease_ends=4 bounded=true close=1 eof=1")
  },
  DRIVER_TIMEOUT_MS,
)

test(
  "a window title carried in a telemetry line fails the closed schema check",
  async () => {
    const result = await runDriver("--negative=window-title")
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain("NEGATIVE_CONTROL=window-title rejected")
  },
  DRIVER_TIMEOUT_MS,
)
