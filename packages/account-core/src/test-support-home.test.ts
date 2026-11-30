import { expect, test } from "bun:test"
import { join } from "node:path"

// Gorky's run of #15803 left omo-login-test-* homes behind after account tests timed out: the abandoned call wrote into
// its home after onTestFinished removed it. The fixture reproduces that late write in its own bun test process, under
// the same preload, whose temp-root teardown fails the run on any entry a test left behind.
test("#given a call that recreates its home after the test finished #when the test process ends #then its teardown finds no leftover", async () => {
  const child = Bun.spawn([process.execPath, "test", "./src/test-support-home.fixture.ts"], {
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = stdout + stderr
  expect({
    code,
    recreated: /late-write recreated \S+omo-login-test-/.test(output),
    leftover: /left \d+ temp entr/.test(output),
  }).toEqual({ code: 0, recreated: true, leftover: false })
})
