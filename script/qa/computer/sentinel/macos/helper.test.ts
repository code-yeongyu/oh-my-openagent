import { expect, test } from "bun:test"

import { Helper } from "./helper.ts"

// A one-shot helper has often stopped reading by the time it is stopped, before its exit is known here.
test.skipIf(process.platform === "win32")(
  "a helper that no longer reads its commands can still be stopped",
  async () => {
    const script = `exec 0<&-; echo '{"ctl":"closed"}'; exec sleep 60`
    const helper = Helper.spawn("one-shot", ["/bin/sh", "-c", script], () => {})
    await helper.next((line) => line.ctl === "closed", 4_000, "its closed stdin")
    const stopping = helper.stop()
    process.kill(helper.pid)
    await stopping
    expect(helper.alive()).toBe(false)
  },
)
