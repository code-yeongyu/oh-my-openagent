import { describe, expect, test } from "bun:test"
import { deflateSync } from "node:zlib"

import type { Engine, Json, JsonObject } from "../linux/lib/engine.ts"
import { borderInk } from "./hosted-macos-engine-leases.ts"
import { aim, fixtureColour } from "./hosted-macos-engine-rig.ts"

/** An engine that answers from `replies` and refuses anything else. */
function engine(replies: Readonly<Record<string, Json>>) {
  const asked: [string, JsonObject | undefined][] = []
  const call: Engine["call"] = async (method, params) => {
    asked.push([method, params])
    const reply = replies[method]
    if (reply === undefined) throw new Error(`${method} was not expected`)
    return reply
  }
  return { asked, call }
}

const window = { id: "42", placement: "other", bounds: { x: 100, y: 200, width: 480, height: 348 } }
const frame = { frameId: "f-1", coordinateWidth: 960, coordinateHeight: 696 }

describe("aiming at the fixture's checkbox", () => {
  test("the point is in the space of a frame taken for this click", async () => {
    const mac = engine({ windows: [window], capture: frame })
    expect(await aim(mac, 7, "background")).toEqual({
      target: "42",
      x: 100,
      y: 456,
      frameId: "f-1",
      delivery: "background",
    })
    expect(mac.asked).toEqual([
      ["windows", { pid: 7 }],
      ["capture", { target: "42" }],
    ])
  })

  test("no window, or a second one, is never guessed between", async () => {
    for (const windows of [[], [window, window]])
      await expect(aim(engine({ windows, capture: frame }), 7, "background")).rejects.toThrow("not one")
  })
})

function png(pixels: readonly (readonly [number, number, number])[]): Uint8Array {
  const chunk = (kind: string, body: Uint8Array): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(body.length)
    return Buffer.concat([length, Buffer.from(kind), body, Buffer.alloc(4)])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(pixels.length, 0)
  header.writeUInt32BE(1, 4)
  header.set([8, 2], 8)
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const row = deflateSync(Buffer.from([0, ...pixels.flat()]))
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", row), chunk("IEND", Buffer.alloc(0))])
}

test("the share of a frame in the fixture's orange leaves white, red and transparent black out", () => {
  const orange = [255, 128, 0] as const
  expect(fixtureColour(png([orange, orange, orange, [255, 255, 255]]))).toBe(0.75)
  expect(
    fixtureColour(
      png([
        [255, 0, 0],
        [0, 0, 0],
      ]),
    ),
  ).toBe(0)
})

test("the border is counted in the colour that grew most while the lease was held", () => {
  const ink = (count: number): number[] => Array.from({ length: count }, (_, at) => at)
  const before = { "#a": ink(60), "#b": ink(0) }
  const during = { "#a": ink(61), "#b": ink(900) }
  expect(borderInk(before, during, { "#a": ink(60), "#b": ink(3) })).toEqual({ before: 0, during: 900, after: 3 })
})
