import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { storeSwitchPort } from "../calls/store"
import { createCredentialStore, credentialEntryName, INTERACTIVE_READ_WAIT, KeychainLockedError } from "../keystore"
import { temporaryHome } from "../test-support"
import { dedicatedFake } from "./dedicated-fake.test-support"
import { API, credentials } from "./fake-keychain.test-support"

// OmO's own keychain (#13116) exists once per user, and switching it off erases it. Only the default omo home uses it: an
// omo with an OMO_HOME of its own keeps its sign-in in the login keychain, so no home can erase another's (#12978).

const before = process.env.OMO_HOME
let home = ""
beforeEach(async () => {
  home = await temporaryHome()
})
afterEach(() => {
  if (before === undefined) delete process.env.OMO_HOME
  else process.env.OMO_HOME = before
})

const useHome = (name: string | undefined) => {
  if (name === undefined) delete process.env.OMO_HOME
  else process.env.OMO_HOME = join(home, name)
}
const access = (fake: ReturnType<typeof dedicatedFake>) => async () => fake.access
const storeOn = (fake: ReturnType<typeof dedicatedFake>) =>
  createCredentialStore(API, {
    secrets: fake.login.secrets,
    platform: "darwin",
    lockProbe: async () => "unlocked",
    notice: () => {},
    wait: INTERACTIVE_READ_WAIT,
    home,
    keychainHelper: {
      access: access(fake),
      silently: (run) => run(),
      ownerMarker: async () => "absent",
      dedicatedStore: fake.state,
      home,
    },
  })
const portOn = (fake: ReturnType<typeof dedicatedFake>) =>
  storeSwitchPort({ api: API, platform: "darwin", state: fake.state, access: access(fake), home })

describe("OmO's own keychain and an omo with a home of its own", () => {
  test("#given the own keychain is on #when such an omo signs in #then its sign-in lies in the login keychain and reads back", async () => {
    const fake = dedicatedFake({ state: "active" })
    useHome("bundled")
    const name = credentialEntryName(API, home)

    await storeOn(fake).write(credentials, "fresh-sign-in")

    expect([fake.login.items.has(name), fake.omo.items.size]).toEqual([true, 0])
    expect((await storeOn(fake).read())?.device.id).toBe(credentials.device.id)
    await storeOn(fake).clear()
    expect(fake.login.items.has(name)).toBe(false)
  })

  test("#given both homes are signed in #when the default one turns its keychain off #then the other keeps its sign-in", async () => {
    const fake = dedicatedFake({ state: "active" })
    useHome(undefined)
    await storeOn(fake).write(credentials, "fresh-sign-in")
    useHome("bundled")
    await storeOn(fake).write(credentials, "fresh-sign-in")

    useHome(undefined)
    expect((await portOn(fake).disable({ discard: false })).kind).toBe("ok")

    expect((await storeOn(fake).read())?.device.id).toBe(credentials.device.id)
    useHome("bundled")
    expect((await storeOn(fake).read())?.device.id).toBe(credentials.device.id)
  })

  test("#given the login keychain is locked #when such an omo reads or stores its sign-in #then it says why and what to do", async () => {
    const fake = dedicatedFake({ loginLocked: true })
    useHome("bundled")

    for (const attempt of [() => storeOn(fake).read(), () => storeOn(fake).write(credentials, "fresh-sign-in")]) {
      const failure: unknown = await attempt().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(KeychainLockedError)
      expect(String(failure)).toContain("security unlock-keychain")
      expect(String(failure)).toContain("OMO_HOME")
      expect(String(failure)).not.toContain("omo account store enable")
    }
    useHome(undefined)
    expect(
      String(
        await storeOn(fake)
          .read()
          .catch((error: unknown) => error),
      ),
    ).toContain("omo account store enable")
  })

  test("#given such an omo #when it is asked to switch the keychain #then it refuses, touches nothing and names the login keychain", async () => {
    const fake = dedicatedFake({ state: "active" })
    useHome("bundled")
    const port = portOn(fake)

    for (const answer of [await port.enable(), await port.disable({ discard: true })])
      expect(answer).toMatchObject({ kind: "refused", code: "switch_failed", store: "login" })

    expect([fake.calls.length, fake.state()]).toEqual([0, "active"])
    expect(port.status()).toMatchObject({ store: "login", state: "absent" })
  })
})
