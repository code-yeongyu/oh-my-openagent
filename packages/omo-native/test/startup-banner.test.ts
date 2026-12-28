import { describe, expect, test } from "bun:test"
import { showStartupBanner, takeStartupBannerShown } from "../startup-banner"

const TERMINAL = { stdin: true, stdout: true, stderr: true }
const BANNER = "omo (omo-ai 1.2.3)\n"

function show(args: string[], terminal = TERMINAL, env: NodeJS.ProcessEnv = {}): string {
  let output = ""
  showStartupBanner({
    args,
    lines: ["omo (omo-ai 1.2.3)"],
    terminal,
    env,
    write: (text) => {
      output += text
    },
  })
  return output
}

describe("showStartupBanner", () => {
  test("an interactive start prints the banner and a loading line the next writer overwrites", () => {
    for (const args of [[], ["--continue"], ["fix the build"], ["--", "-h"]]) {
      const output = show(args)
      expect(output).toStartWith(BANNER)
      expect(output).toContain("Loading OmO")
      expect(output).toEndWith("\r")
    }
  })

  test("a start that draws no session prints the banner alone", () => {
    expect(show(["-h"])).toBe(BANNER)
    expect(show([], { ...TERMINAL, stdin: false })).toBe(BANNER)
    expect(show([], { ...TERMINAL, stdout: false })).toBe(BANNER)
  })

  test("commands, print mode, rpc mode and a redirected stderr print nothing", () => {
    for (const args of [["thread", "list"], ["remote", "attach"], ["chat"], ["-p", "hi"], ["--mode", "rpc"], ["-v"]])
      expect(show(args)).toBe("")
    expect(show([], { ...TERMINAL, stderr: false })).toBe("")
  })

  test("a re-executed start stays silent until the engine process takes the mark", () => {
    const env: NodeJS.ProcessEnv = {}
    expect(show([], TERMINAL, env)).not.toBe("")
    expect(show([], TERMINAL, env)).toBe("")
    expect(takeStartupBannerShown(env)).toBe(true)
    expect(env).toEqual({})
    expect(takeStartupBannerShown(env)).toBe(false)
  })
})
