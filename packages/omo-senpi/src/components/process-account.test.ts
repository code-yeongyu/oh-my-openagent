import { describe, expect, test } from "bun:test"

import { accountId, parseWhoamiUserSid, readProcessAccount, whoamiPath } from "./process-account"

// The one account derivation behind every principal and same-account check (security design section 3): a POSIX uid,
// or on Windows the process token's user SID, read through its source so a Linux run exercises the Windows path.
const row = (sid: string) => `"desktop-1\\alice","${sid}"\r\n`
const windows = (answer: (file: string) => string, systemRoot: string | null = "C:\\Windows") => {
  const ran: string[] = []
  const source = {
    getuid: undefined,
    systemRoot: systemRoot ?? undefined,
    run: (file: string) => {
      ran.push(file)
      return answer(file)
    },
  }
  return { source, ran }
}

describe("this process's account", () => {
  test("#given a platform with getuid #when the account is read #then it is that uid and nothing is run", () => {
    const { source, ran } = windows(() => row("S-1-5-18"))
    expect(readProcessAccount({ ...source, getuid: () => 501 })).toEqual({ uid: 501 })
    expect(ran).toEqual([])
  })

  test("#given Windows #when whoami names the token's user #then the account is that SID", () => {
    const sid = "S-1-5-21-1004336348-1177238915-682003330-1001"
    expect(readProcessAccount(windows(() => row(sid)).source)).toEqual({ sid })
  })

  test("#given a whoami earlier on PATH #when the account is read #then only System32's whoami runs, by absolute path", () => {
    // A bare "whoami" would be resolved through PATH; the runner answers only for System32's.
    const { source, ran } = windows((file) =>
      file === "C:\\Windows\\System32\\whoami.exe" ? row("S-1-5-18") : row("S-1-5-21-6-6-6-666"),
    )
    expect(readProcessAccount(source)).toEqual({ sid: "S-1-5-18" })
    expect(ran).toEqual(["C:\\Windows\\System32\\whoami.exe"])
    expect(whoamiPath("relative\\Windows")).toBeUndefined()
    expect(whoamiPath(undefined)).toBeUndefined()
  })

  test("#given two Windows accounts, and a POSIX uid #when their ids are compared #then no two are equal", () => {
    const ids = [
      accountId(readProcessAccount(windows(() => row("S-1-5-21-1-2-3-1001")).source)),
      accountId(readProcessAccount(windows(() => row("S-1-5-21-1-2-3-1002")).source)),
      accountId(readProcessAccount({ ...windows(() => "").source, getuid: () => 0 })),
    ]
    expect(new Set(ids.map(String)).size).toBe(3)
  })

  test("#given Windows and no readable SID #when the account is read #then it refuses, with no fallback identity", () => {
    const refusals = [
      windows(() => {
        throw new Error("spawn ENOENT")
      }).source,
      windows(() => '"desktop-1\\alice","not-a-sid"').source,
      windows(() => "").source,
      windows(() => row("S-1-5-18"), null).source,
      windows(() => row("S-1-5-18"), "Windows").source,
    ]
    for (const source of refusals) expect(() => readProcessAccount(source)).toThrow(TypeError)
  })

  test("#given whoami output #when it is parsed #then only one row with one NT-authority SID is an answer", () => {
    expect(parseWhoamiUserSid(row("S-1-5-18"))).toBe("S-1-5-18")
    expect(parseWhoamiUserSid(row("S-1-1-0"))).toBeUndefined()
    expect(parseWhoamiUserSid(`${row("S-1-5-18")}${row("S-1-5-19")}`)).toBeUndefined()
    expect(parseWhoamiUserSid('"S-1-5-18","alice"')).toBeUndefined()
    expect(parseWhoamiUserSid('"a","b","S-1-5-18"')).toBeUndefined()
    expect(parseWhoamiUserSid("S-1-5-18")).toBeUndefined()
  })
})
