import { describe, expect, test } from "bun:test"

import { Helper } from "./helper.ts"

const shell = (script: string): Helper => Helper.spawn("typist", ["/bin/sh", "-c", script], () => {})
const DEAF = `exec 0<&-; echo '{"ctl":"deaf"}'; exec sleep 60`
const NOT_READING = `echo '{"ctl":"up"}'; exec sleep 60`

async function stopByKilling(helper: Helper): Promise<void> {
  const stopping = helper.stop()
  process.kill(helper.pid)
  await stopping
}

// The helpers are driven through a POSIX shell; the ones they stand in for exist only on macOS.
describe.skipIf(process.platform === "win32")("a helper whose input is closed", () => {
  test("can be stopped while its exit is still unknown", async () => {
    const helper = shell(DEAF)
    await helper.next((line) => line.ctl === "deaf", 4_000, "its closed input")
    await stopByKilling(helper)
    expect(helper.alive()).toBe(false)
  })

  test("fails the command sent to it, naming both, and can still be stopped afterwards", async () => {
    const helper = shell(DEAF)
    await helper.next((line) => line.ctl === "deaf", 4_000, "its closed input")
    expect(() => helper.send("type")).toThrow('typist: could not send "type": EPIPE')
    await stopByKilling(helper)
    expect(helper.alive()).toBe(false)
  })

  test("can be stopped with a command still in the pipe", async () => {
    const helper = shell(NOT_READING)
    await helper.next((line) => line.ctl === "up", 4_000, "its first line")
    helper.send(`type ${"a".repeat(1_000_000)}`)
    await stopByKilling(helper)
    expect(helper.alive()).toBe(false)
  })

  test("fails the replies being waited for when it dies with a command still in the pipe", async () => {
    const helper = shell(NOT_READING)
    await helper.next((line) => line.ctl === "up", 4_000, "its first line")
    const reply = helper.next((line) => line.ctl === "reply", 4_000, "a reply")
    helper.send(`type ${"a".repeat(1_000_000)}`)
    process.kill(helper.pid)
    await expect(reply).rejects.toThrow('typist: could not send "type')
    await expect(helper.next(() => true, 4_000, "anything")).rejects.toThrow("could not send")
    expect(() => helper.send("reset")).toThrow("could not send")
    await helper.stop()
  })
})
