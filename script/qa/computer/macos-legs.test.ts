import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Engine } from "./linux/lib/engine.ts"
import { consentingLauncher, executableIn } from "./macos-legs.ts"

const dir = mkdtempSync(join(tmpdir(), "macos-legs-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("building the engines", () => {
  test("the executable is the last one cargo names, and none is an error", () => {
    const messages = [
      '{"executable":null}',
      '{"executable":"/t/build-script"}',
      "note",
      '{"executable":"/t/engine"}',
      "{}",
    ]
    expect(executableIn(messages.join("\n"))).toBe("/t/engine")
    expect(() => executableIn('{"executable":null}')).toThrow("cargo named no executable")
  })
})

// The launcher is a bash script, and only macOS starts it for real.
describe.skipIf(process.platform === "win32")("the engine started from a test binary", () => {
  test("answers as an engine: harness lines are dropped and it keeps the launcher's process id", async () => {
    const harness = join(dir, "engine test")
    writeFileSync(
      harness,
      `#!/bin/bash
echo "running 1 test"
[[ "$*" == "--ignored --exact --nocapture --test-threads=2 live::serve_with_consent" ]] || exit 9
while read -r line; do
  echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"result\\":[$PPID,$$]}"
done
echo "test live::serve_with_consent ... ok"
`,
      { mode: 0o755 },
    )
    const launcher = join(dir, "launcher")
    writeFileSync(launcher, consentingLauncher(harness), { mode: 0o755 })
    const engine = new Engine(launcher, process.env)
    try {
      const reply = await engine.call("engine.hello")
      expect(reply).toEqual([process.pid, expect.any(Number)])
    } finally {
      await engine.close()
    }
  })
})
