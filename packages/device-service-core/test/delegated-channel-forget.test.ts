import { describe, expect, test } from "bun:test"
import { followDelegatedChannel } from "../src/delegated-channel.ts"
import type { LocalEvent } from "../src/local-api/protocol.ts"

// A command that stopped waiting (request_timeout) has no reader for its reply: the channel must not keep it for the
// attach's lifetime (#14041 review L2).
const reply = (commandId: string) =>
  ({
    type: "event",
    kind: "session.command_event",
    device: "b",
    command_id: commandId,
    response: { type: "response", success: true },
  }) as unknown as LocalEvent

describe("delegated channel forget", () => {
  test("a reply that arrives after its command was forgotten is dropped, another command's is kept", () => {
    const channel = followDelegatedChannel("b")
    channel.forget("c1")
    channel.accept(reply("c1"))
    channel.accept(reply("c2"))
    expect(channel.takeReply("c1")).toBeUndefined()
    expect(channel.takeReply("c2")).toEqual({ type: "response", success: true })
    channel.accept(reply("c1"))
    expect(channel.takeReply("c1")).toEqual({ type: "response", success: true })
  })

  test("a reply already held when its command is forgotten is dropped at once", () => {
    const channel = followDelegatedChannel("b")
    channel.accept(reply("c1"))
    channel.forget("c1")
    expect(channel.takeReply("c1")).toBeUndefined()
  })

  test("forgotten ids are bounded FIFO, cleared on channel close, and stop() ignores late events", () => {
    const channel = followDelegatedChannel("b")
    for (let i = 0; i < 1_025; i += 1) channel.forget(`c-${i}`)
    // c-0 was evicted FIFO once the 1,024 bound was exceeded; c-1024 is still remembered.
    channel.accept(reply("c-0"))
    channel.accept(reply("c-1024"))
    expect(channel.takeReply("c-0")).toEqual({ type: "response", success: true })
    expect(channel.takeReply("c-1024")).toBeUndefined()

    // Channel close clears pending forgotten ids.
    channel.forget("after-close")
    channel.accept({
      type: "event",
      kind: "session.channel_closed",
      device: "b",
      reason: "eof",
    } as unknown as LocalEvent)
    channel.accept(reply("after-close"))
    expect(channel.takeReply("after-close")).toEqual({ type: "response", success: true })

    // stop() clears forgotten ids so a reused channel does not retain timed-out entries.
    channel.forget("after-stop")
    channel.stop()
    channel.accept(reply("after-stop"))
    expect(channel.takeReply("after-stop")).toEqual({ type: "response", success: true })
  })

  test("incomplete blobs beyond the cap evict the oldest abandoned blob and report a loss", () => {
    const channel = followDelegatedChannel("b")
    const losses: string[] = []
    channel.onLoss((reason) => losses.push(reason))
    for (let i = 0; i <= 64; i += 1) {
      channel.accept({
        type: "event",
        kind: "session.command_event",
        device: "b",
        blob: { id: `blob-${i}`, bytes: 10, sha256: "00" },
      } as unknown as LocalEvent)
    }
    expect(losses).toEqual(["command blob dropped (64 held)"])
  })
})
