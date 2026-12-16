import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

async function runCursorTests(...flags: string[]) {
  const cargo = Bun.spawn(
    ["cargo", "test", "--locked", "-p", "omo-computer-session", "--lib", ...flags, "mutate::tests::cursor_presence::"],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 240_000,
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(cargo.stdout).text(),
    new Response(cargo.stderr).text(),
    cargo.exited,
  ])
  if (code !== 0) throw new Error(`cargo test exited ${code}\n${stdout}\n${stderr}`)
  return stdout
}

// Compile the Rust fixture before timing the five scenarios.
await runCursorTests("--no-run")

test("row 52(c) drives the production cursor report and input boundaries", async () => {
  const stdout = await runCursorTests()
  expect(stdout).toContain("test result: ok. 5 passed;")
  console.info(stdout.trim())
})
