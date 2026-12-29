import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createCredentialStore, credentialEntryName, credentialId, type SecretApi, tidyWindowsSignIn } from "./keystore"
import { grant, privateKeys, temporaryHome } from "./test-support"

// An omo with an OMO_HOME of its own has a sign-in of its own (#12978, docs/reference/omo-home.md): its lock lies in that
// home, so an entry shared with the default home would be renewed by two processes at once.

const api = "https://accounts.example.test"
const before = process.env.OMO_HOME

afterEach(() => {
  if (before === undefined) delete process.env.OMO_HOME
  else process.env.OMO_HOME = before
})

/** One credential store of the operating system, as every omo of a person sees it. */
function osStore() {
  const entries = new Map<string, string>()
  const id = (key: { readonly service: string; readonly name: string }) => `${key.service}/${key.name}`
  const secrets: SecretApi = {
    get: async (key) => entries.get(id(key)) ?? null,
    set: async (key) => void entries.set(id(key), key.value),
    delete: async (key) => entries.delete(id(key)),
  }
  return { entries, secrets }
}

const signIn = (accessToken: string) => ({ ...grant, ...privateKeys, accessToken })

/** The sign-in as an omo started with this OMO_HOME uses it. */
function omoWith(omoHome: string | undefined, os: ReturnType<typeof osStore>, home: string) {
  const inHome = async <T>(run: () => Promise<T>): Promise<T> => {
    if (omoHome === undefined) delete process.env.OMO_HOME
    else process.env.OMO_HOME = omoHome
    return run()
  }
  const store = () =>
    createCredentialStore(api, { secrets: os.secrets, platform: "win32", home, lockProbe: async () => "unlocked" })
  return {
    write: (token: string) => inHome(() => store().write(signIn(token))),
    token: () => inHome(async () => (await store().read())?.accessToken),
    signOut: () => inHome(() => store().clear()),
    start: () => inHome(() => tidyWindowsSignIn(api, { secrets: os.secrets, platform: "win32", home })),
  }
}

describe("the sign-in of an omo home", () => {
  test("#given a sign-in in the default home #when an omo with another home starts #then it is signed out", async () => {
    const [home, os] = [await temporaryHome(), osStore()]
    await omoWith(undefined, os, home).write("the user's")

    expect(await omoWith(join(home, "bundled"), os, home).token()).toBeUndefined()
  })

  test("#given sign-ins in three homes #when one signs out #then the other two keep theirs", async () => {
    const [home, os] = [await temporaryHome(), osStore()]
    const [own, one, two] = [undefined, join(home, "one"), join(home, "two")].map((dir) => omoWith(dir, os, home))
    if (own === undefined || one === undefined || two === undefined) throw new Error("three homes")
    await own.write("the user's")
    await one.write("one's")
    // Longer than one Windows entry, so it has parts beside its own.
    await two.write("2".repeat(6000))

    await one.signOut()

    expect([await own.token(), await one.token(), (await two.token())?.length]).toEqual(["the user's", undefined, 6000])
    await two.signOut()
    expect(await own.token()).toBe("the user's")
    expect(os.entries.size).toBe(1)
  })

  test("#given parts left by another home's sign-in #when omo starts #then its clean-up leaves them alone", async () => {
    const [home, os] = [await temporaryHome(), osStore()]
    const bundled = omoWith(join(home, "bundled"), os, home)
    await bundled.write("b".repeat(6000))
    for (const name of os.entries.keys()) if (!/\.[ab]\.\d+$/.test(name)) os.entries.delete(name)
    const parts = os.entries.size
    expect(parts).toBeGreaterThan(1)

    await omoWith(undefined, os, home).start()
    expect(os.entries.size).toBe(parts)
    await bundled.start()
    expect(os.entries.size).toBe(0)
  })

  test("#given OMO_HOME names the default home, also through a link #when its sign-in is read #then it is the default one", async () => {
    const [home, os] = [await temporaryHome(), osStore()]
    await mkdir(join(home, ".omo"))
    await symlink(join(home, ".omo"), join(home, "link"), "junction")
    await omoWith(undefined, os, home).write("the user's")

    for (const same of [join(home, ".omo"), `${join(home, ".omo")}/`, join(home, "link"), " "])
      expect(await omoWith(same, os, home).token()).toBe("the user's")
  })

  test("#given the default home #when it signs in #then the entry has the name every earlier omo gave it", async () => {
    const [home, os] = [await temporaryHome(), osStore()]
    await omoWith(undefined, os, home).write("the user's")

    // Older versions on the same computer look for this name; another one would sign them out, and this one after them.
    expect([...os.entries.keys()]).toEqual([`omo-cli/${createHash("sha256").update(api).digest("hex")}`])
  })

  test("#given a file system that cannot answer for the default home #when it signs in #then it still has its entry", async () => {
    const blocked = join(await temporaryHome(), "a file")
    await writeFile(blocked, "")

    // Any path below a file fails with another error than "not there".
    delete process.env.OMO_HOME
    expect(credentialEntryName(api, join(blocked, "home"))).toBe(credentialId(api))
  })

  test("#given a home that does not exist yet #when it is created later #then the sign-in stays the same one", async () => {
    const [home, os] = [await temporaryHome(), osStore()]
    const later = join(home, "not", "there yet")
    await omoWith(later, os, home).write("kept")
    await mkdir(later, { recursive: true })

    expect(await omoWith(later, os, home).token()).toBe("kept")
  })
})
