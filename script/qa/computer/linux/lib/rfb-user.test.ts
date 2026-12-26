import { describe, expect, test } from "bun:test"
import { keyEvent, pointerEvent } from "./rfb-user.ts"

describe("the RFB messages of the session's user", () => {
  test("#given a keysym #when it goes down #then the message carries it big-endian", () => {
    expect([...keyEvent(0xff1b, true)]).toEqual([4, 1, 0, 0, 0, 0, 0xff, 0x1b])
    expect([...keyEvent(0x61, false)]).toEqual([4, 0, 0, 0, 0, 0, 0, 0x61])
  })

  test("#given a point #when a button is held #then the mask and the point are in place", () => {
    expect([...pointerEvent(0x0102, 0x0304, 1)]).toEqual([5, 1, 1, 2, 3, 4])
  })
})
