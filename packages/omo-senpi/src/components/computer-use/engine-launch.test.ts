import { expect, test } from "bun:test"

import { namingTheDesktop } from "./engine-launch"

test("a Mac's engine is told to drive that Mac, unless the environment names another desktop", () => {
  expect(namingTheDesktop({ HOME: "/home" }, "darwin")).toEqual({ HOME: "/home", OMO_COMPUTER_BACKEND: "macos" })
  const fake = { OMO_COMPUTER_BACKEND: "fake" }
  expect(namingTheDesktop(fake, "darwin")).toEqual(fake)
  // The engine has no desktop of its own choice there, and says so.
  for (const platform of ["linux", "win32"])
    expect(namingTheDesktop({ HOME: "/home" }, platform)).toEqual({ HOME: "/home" })
})
