import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"

import { userHomeDir } from "./home-directory"

describe("userHomeDir", () => {
  test("#given HOME is set on POSIX #when resolving #then HOME wins over the OS answer", () => {
    expect(userHomeDir({ HOME: "/moved/home", USERPROFILE: "C:\\Users\\other" }, "linux")).toBe("/moved/home")
  })

  test("#given HOME is empty on POSIX #when resolving #then the OS answer is used", () => {
    expect(userHomeDir({ HOME: "" }, "darwin")).toBe(homedir())
  })

  test("#given HOME is unset on POSIX #when resolving #then the OS answer is used", () => {
    expect(userHomeDir({ USERPROFILE: "C:\\Users\\other" }, "linux")).toBe(homedir())
  })

  test("#given USERPROFILE is set on Windows #when resolving #then USERPROFILE wins and HOME is ignored", () => {
    expect(userHomeDir({ HOME: "/c/msys/home", USERPROFILE: "C:\\Users\\me" }, "win32")).toBe("C:\\Users\\me")
  })

  test("#given USERPROFILE is unset on Windows #when resolving #then the OS answer is used even with HOME set", () => {
    expect(userHomeDir({ HOME: "/c/msys/home" }, "win32")).toBe(homedir())
  })

  test("#given HOME changes after the first call #when resolving again #then the new HOME is returned", () => {
    const env: Record<string, string | undefined> = { HOME: "/first" }
    expect(userHomeDir(env, "linux")).toBe("/first")
    env["HOME"] = "/second"
    expect(userHomeDir(env, "linux")).toBe("/second")
  })
})
