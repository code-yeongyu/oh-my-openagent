import { expect, spyOn, test } from "bun:test"
import { PassThrough } from "node:stream"
import { readFrames } from "./framing"

test("a frame that arrives in many chunks is joined once, at its delimiter, not re-copied per chunk (#11797)", () => {
  // given a 1 MiB frame split into 256 chunks
  const stream = new PassThrough()
  const received: unknown[] = []
  readFrames(
    stream,
    (packet) => received.push(packet),
    () => undefined,
  )
  const line = Buffer.from(`${JSON.stringify({ blob: "x".repeat(1024 * 1024) })}\n`)
  const step = Math.ceil(line.length / 256)
  const concat = spyOn(Buffer, "concat")
  try {
    // when every chunk is delivered
    for (let offset = 0; offset < line.length; offset += step) stream.emit("data", line.subarray(offset, offset + step))

    // then the frame parsed whole and the buffered bytes were copied once
    expect(received).toEqual([{ blob: "x".repeat(1024 * 1024) }])
    expect(concat).toHaveBeenCalledTimes(1)
  } finally {
    concat.mockRestore()
    stream.destroy()
  }
})

test("a frame split across chunks next to a whole one keeps both frames intact", () => {
  // given two frames whose boundary falls inside a chunk
  const stream = new PassThrough()
  const received: unknown[] = []
  readFrames(
    stream,
    (packet) => received.push(packet),
    () => undefined,
  )
  const bytes = Buffer.from('{"a":1}\n{"b":2}\n')

  // when they arrive in three uneven chunks
  stream.emit("data", bytes.subarray(0, 3))
  stream.emit("data", bytes.subarray(3, 11))
  stream.emit("data", bytes.subarray(11))

  // then each frame is delivered once, in order
  expect(received).toEqual([{ a: 1 }, { b: 2 }])
  stream.destroy()
})
