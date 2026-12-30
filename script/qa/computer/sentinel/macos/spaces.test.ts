import { expect, spyOn, test } from "bun:test"

import type { MacSession } from "./session.ts"
import { onSecondDesktop } from "./spaces.ts"

/** A session whose planter moves between desktops as asked, or finds none there. */
function desktops(switched = true) {
  const moves: string[] = []
  const planter = { next: async () => ({ switched }), send: (command: string) => void moves.push(command) }
  return { moves, session: { planter } as unknown as MacSession }
}

const LEFT = ["move-space 123"]

test("work on the second desktop goes back to the first, whether it ended well or not", async () => {
  const well = desktops()
  expect(await onSecondDesktop(well.session, async () => "done")).toBe("done")
  expect(well.moves).toEqual(LEFT)

  const failed = desktops()
  const work = async () => {
    throw new Error("the engine died")
  }
  await expect(onSecondDesktop(failed.session, work)).rejects.toThrow("the engine died")
  expect(failed.moves).toEqual(LEFT)
})

test("a way back that fails too does not hide why the work failed", async () => {
  const said = spyOn(console, "error").mockImplementation(() => {})
  try {
    const work = async () => {
      throw new Error("the engine died")
    }
    await expect(onSecondDesktop(desktops(false).session, work)).rejects.toThrow("the engine died")
    expect(String(said.mock.calls[0]?.[0])).toContain("no Space to the left")
  } finally {
    said.mockRestore()
  }
})
