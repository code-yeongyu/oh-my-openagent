import { expect, test } from "bun:test"

const root = new URL("../../../..", import.meta.url).pathname.replace(/\/$/, "")
const bridge = `${root}/script/qa/computer/conformance/t3-session-bridge.ts`

async function runBridge(...args: string[]) {
  const proc = Bun.spawn(["bun", "--no-install", bridge, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, RUSTUP_AUTO_INSTALL: "0" },
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { status: await proc.exited, stdout, stderr }
}

test("runs the fake session through the local judge", async () => {
  const result = await runBridge()
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("T3_BRIDGE_PASS")
})

test("fails closed when the bridge evidence marker is missing", async () => {
  const result = await runBridge("--negative=missing-marker")
  expect(result.status).not.toBe(0)
  expect(`${result.stdout}\n${result.stderr}`).toContain("no T3_EVIDENCE line")
})

test("fails closed for malformed and duplicate lease contracts", async () => {
  const malformed = await runBridge("--negative=malformed")
  expect(malformed.status).toBe(0)
  expect(malformed.stdout).toContain("NEGATIVE_CONTROL=malformed rejected")

  const duplicate = await runBridge("--negative=duplicate-end")
  expect(duplicate.status).toBe(0)
  expect(duplicate.stdout).toContain("NEGATIVE_CONTROL=duplicate-end rejected")
})
