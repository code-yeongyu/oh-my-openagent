import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { type ColdWakeHost, installColdWake, uninstallColdWake } from "../../src/cold-wake/index.ts"
import { SessionHostLaunch } from "../../src/cold-wake/session-host-unit.ts"
import { fakeLaunchd, fakeSystemd, LABEL_PLIST, removeTempHomes, UNIT_DIR } from "./cold-wake-fakes.ts"

// Two omo homes of one user share the session host unit's name (#18037), so the home that has it keeps it (#12978).

afterEach(removeTempHomes)

const BUNDLED = "/srv/bundled"
const launchOf = (omoHome: string | undefined, agentDir: string) =>
  SessionHostLaunch.from({ omoBin: "/opt/omo", execPath: "/opt/omo", agentDir, ...(omoHome ? { omoHome } : {}) })
const bundled = launchOf(BUNDLED, `${BUNDLED}/agent`)

const world = (platform: "linux" | "darwin") => {
  const fake = platform === "linux" ? fakeSystemd() : fakeLaunchd()
  const host: ColdWakeHost = fake.host
  const unit =
    platform === "linux"
      ? join(UNIT_DIR(fake.home), "omo-session-host.service")
      : LABEL_PLIST(fake.home, "ai.omo.session-host")
  return { host, unit, runs: fake.runs, users: launchOf(undefined, join(fake.home, ".omo", "agent")) }
}

describe.each(["linux", "darwin"] as const)("the session host unit on %s", (platform) => {
  test("#given either home has it #when the other sets up or removes its own #then nothing is touched and the owner is named", async () => {
    for (const first of ["users", "bundled"] as const) {
      const { host, unit, runs, users } = world(platform)
      const [owner, other] = first === "users" ? [users, bundled] : [bundled, users]
      expect((await installColdWake(host, owner)).kind).toBe("installed")
      const text = readFileSync(unit, "utf8")
      runs.length = 0

      const omoHome = first === "users" ? join(host.home, ".omo") : BUNDLED
      expect(await installColdWake(host, other)).toEqual({ kind: "other_home", unit, omoHome })
      expect(await uninstallColdWake(host, other)).toEqual({ kind: "other_home", unit, omoHome })

      expect([readFileSync(unit, "utf8"), runs]).toEqual([text, []])
      expect((await uninstallColdWake(host, owner)).kind).toBe("removed")
      expect(existsSync(unit)).toBe(false)
    }
  })

  test("#given an older omo wrote the unit without its home #when the homes set up theirs #then the agent dir's home has it, else the default one", async () => {
    const { host, unit, users } = world(platform)
    await installColdWake(host, launchOf(undefined, `${BUNDLED}/agent`))
    expect((await installColdWake(host, bundled)).kind).toBe("installed")
    expect(readFileSync(unit, "utf8")).toContain(BUNDLED)

    const second = world(platform)
    await installColdWake(second.host, launchOf(undefined, "/srv/profile-b/agent"))
    expect((await installColdWake(second.host, bundled)).kind).toBe("other_home")
    expect((await installColdWake(second.host, second.users)).kind).toBe("installed")
    expect((await installColdWake(host, users)).kind).toBe("other_home")
  })

  test("#given one home #when its agent dir changes #then it still sets up and removes its own unit", async () => {
    for (const omoHome of [undefined, BUNDLED]) {
      const { host, unit } = world(platform)
      await installColdWake(host, launchOf(omoHome, "/srv/one/agent"))
      const moved = launchOf(omoHome, "/srv/two/agent")
      expect((await installColdWake(host, moved)).kind).toBe("installed")
      expect(readFileSync(unit, "utf8")).toContain("/srv/two/agent")
      expect((await uninstallColdWake(host, moved)).kind).toBe("removed")
    }
  })
})
