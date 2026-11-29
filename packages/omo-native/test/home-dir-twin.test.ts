import { describe, expect, test } from "bun:test"

import { userHomeDir as sharedUserHomeDir } from "../../utils/src/home-directory"
import { userHomeDir as launcherUserHomeDir } from "../bin/lib/agent-dir.js"

// Cross-language contract (#15526): bin/ ships unbuilt, so agent-dir.js keeps a plain-JS copy of the shared
// resolver. Both must answer the same home for every environment and platform.
describe("launcher userHomeDir twin", () => {
  const cases: readonly [Record<string, string | undefined>, NodeJS.Platform][] = [
    [{ HOME: "/moved/home", USERPROFILE: "C:\\Users\\other" }, "linux"],
    [{ HOME: "" }, "darwin"],
    [{}, "linux"],
    [{ HOME: "/c/msys/home", USERPROFILE: "C:\\Users\\me" }, "win32"],
    [{ HOME: "/c/msys/home", USERPROFILE: "" }, "win32"],
  ]

  test("#given each environment and platform #when both resolvers run #then they return the same home", () => {
    for (const [env, platform] of cases)
      expect(launcherUserHomeDir(env, platform)).toBe(sharedUserHomeDir(env, platform))
  })
})
