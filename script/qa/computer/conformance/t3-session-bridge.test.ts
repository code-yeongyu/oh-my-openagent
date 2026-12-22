import { expect, test } from "bun:test"

const root = new URL("../../../..", import.meta.url).pathname.replace(/\/$/, "")
const bridge = `${root}/script/qa/computer/conformance/t3-session-bridge.ts`
// The bridge runs `cargo test`; a fresh target needs longer than bun's default 5 s test timeout.
const BRIDGE_TIMEOUT_MS = 180_000

async function runBridge(...args: string[]) {
  const proc = Bun.spawn([process.execPath, "--no-install", bridge, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, RUSTUP_AUTO_INSTALL: "0" },
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { status: await proc.exited, stdout, stderr }
}

test(
  "runs the fake session through the local judge",
  async () => {
    const result = await runBridge()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("T3_BRIDGE_PASS")
  },
  BRIDGE_TIMEOUT_MS,
)

test(
  "fails closed when the bridge evidence marker is missing",
  async () => {
    const result = await runBridge("--negative=missing-marker")
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}\n${result.stderr}`).toContain("no T3_EVIDENCE line")
  },
  BRIDGE_TIMEOUT_MS,
)

test(
  "fails closed for malformed and duplicate lease contracts",
  async () => {
    const malformed = await runBridge("--negative=malformed")
    expect(malformed.status).toBe(0)
    expect(malformed.stdout).toContain("NEGATIVE_CONTROL=malformed rejected")

    const duplicate = await runBridge("--negative=duplicate-end")
    expect(duplicate.status).toBe(0)
    expect(duplicate.stdout).toContain("NEGATIVE_CONTROL=duplicate-end rejected")
  },
  BRIDGE_TIMEOUT_MS,
)
