import { describe, expect, test } from "bun:test"

import { accountId, parseWhoamiUserSid, readProcessAccount } from "./process-account"

// The one account derivation behind every principal and same-account check (security design section 3): a POSIX uid,
// or on Windows the process token's user SID, read through its source so a Linux run exercises the Windows path.
const windows = (whoami: () => string) => ({ getuid: undefined, readTokenUserSid: whoami })
const row = (sid: string) => `"desktop-1\\alice","${sid}"\r\n`

describe("this process's account", () => {
  test("#given a platform with getuid #when the account is read #then it is that uid and no SID is read", () => {
    const account = readProcessAccount({
      getuid: () => 501,
      readTokenUserSid: () => {
        throw new Error("a POSIX process must not read a SID")
      },
    })
    expect(account).toEqual({ uid: 501 })
  })

  test("#given Windows #when whoami names the token's user #then the account is that SID", () => {
    const sid = "S-1-5-21-1004336348-1177238915-682003330-1001"
    expect(readProcessAccount(windows(() => row(sid)))).toEqual({ sid })
  })

  test("#given two Windows accounts, and a POSIX uid #when their ids are compared #then no two are equal", () => {
    const ids = [
      accountId(readProcessAccount(windows(() => row("S-1-5-21-1-2-3-1001")))),
      accountId(readProcessAccount(windows(() => row("S-1-5-21-1-2-3-1002")))),
      accountId(readProcessAccount({ getuid: () => 0, readTokenUserSid: () => "" })),
    ]
    expect(new Set(ids.map(String)).size).toBe(3)
  })

  test("#given Windows and no readable SID #when the account is read #then it refuses, with no fallback identity", () => {
    const failing = windows(() => {
      throw new Error("spawn whoami ENOENT")
    })
    expect(() => readProcessAccount(failing)).toThrow(TypeError)
    expect(() => readProcessAccount(windows(() => '"desktop-1\\alice","not-a-sid"'))).toThrow(TypeError)
    expect(() => readProcessAccount(windows(() => ""))).toThrow(TypeError)
  })

  test("#given whoami output #when it is parsed #then only a SID in the row's last column is taken", () => {
    expect(parseWhoamiUserSid(row("S-1-5-18"))).toBe("S-1-5-18")
    expect(parseWhoamiUserSid('"S-1-5-18","alice"')).toBeUndefined()
    expect(parseWhoamiUserSid("S-1-5-18")).toBeUndefined()
  })
})
