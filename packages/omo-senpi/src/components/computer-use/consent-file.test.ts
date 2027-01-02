import { afterEach, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { chmod, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { type ConsentDecisions, handOverConsent, sealConsent } from "./consent-file"

const allowed: ConsentDecisions = { settings: { enabled: true }, permissions: { read: "allow", exec: "allow" } }
const readOnly: ConsentDecisions = { settings: { enabled: true }, permissions: { read: "allow", exec: "deny" } }

const roots: string[] = []

async function runtimeDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-consent-"))
  roots.push(root)
  return root
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function written(env: Readonly<Record<string, string>>) {
  const path = env.OMO_COMPUTER_CONSENT_FILE ?? ""
  const { seal, body }: { seal: string; body: string } = JSON.parse(await readFile(path, "utf8"))
  const key = Buffer.from(env.OMO_COMPUTER_CONSENT_KEY ?? "", "hex")
  expect(seal).toBe(createHmac("sha256", key).update(body).digest("hex"))
  const { revision, view }: { revision: number; view: { grants: string[] } } = JSON.parse(body)
  return { path, revision, view }
}

describe("#given the files the engine's own tests read", () => {
  test("#when the same decisions are sealed #then the bytes are the same", async () => {
    const fixture = join(import.meta.dir, "../../../../../crates/omo-computer-session/fixtures/consent-files.json")
    const { key, files }: { key: string; files: Record<string, string> } = JSON.parse(await readFile(fixture, "utf8"))
    const seal = (revision: number, decisions: ConsentDecisions) =>
      sealConsent(Buffer.from(key, "hex"), revision, decisions)

    expect(seal(1, allowed)).toBe(files.allowed ?? "")
    expect(seal(2, readOnly)).toBe(files.readOnly ?? "")
    const denied = { read: "deny", exec: "deny" } as const
    expect(seal(4, { settings: { enabled: false }, permissions: denied })).toBe(files.off ?? "")
    const chord = { enabled: true, stopHotkey: "ctrl+alt+k" }
    expect(seal(5, { ...allowed, settings: chord })).toBe(files.withChord ?? "")
  })
})

describe.skipIf(process.platform === "win32")("#given a host that launches an engine", () => {
  test("#when it hands the consent over #then one private file in a directory of its own holds it", async () => {
    const root = await runtimeDir()
    const [one, two] = await Promise.all([handOverConsent(allowed, root), handOverConsent(allowed, root)])
    const { path } = await written(one.env)
    const other = await written(two.env)

    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700)
    expect(await readdir(dirname(path))).toHaveLength(1)
    expect(dirname(other.path)).not.toBe(dirname(path))
    expect(two.env.OMO_COMPUTER_CONSENT_KEY).not.toBe(one.env.OMO_COMPUTER_CONSENT_KEY)
  })

  test("#when input is to be asked for each time #then the engine is not told that it is allowed", async () => {
    const ask = { ...allowed, permissions: { read: "allow", exec: "ask" } } as const
    const { env } = await handOverConsent(ask, await runtimeDir())
    expect((await written(env)).view.grants).toEqual(["computer:read"])
  })

  test("#when the user confirms and the confirmation is over #then input is allowed for exactly that time", async () => {
    const ask = { ...allowed, permissions: { read: "allow", exec: "ask" } } as const
    const consent = await handOverConsent(ask, await runtimeDir())
    await consent.update(allowed)
    expect((await written(consent.env)).view.grants).toEqual(["computer:read", "computer:exec"])
    await consent.update(ask)
    expect((await written(consent.env)).view.grants).toEqual(["computer:read"])
  })

  test("#when the decision changes twice at once #then the last one stands under a higher revision", async () => {
    const consent = await handOverConsent(allowed, await runtimeDir())
    await Promise.all([consent.update(allowed), consent.update(readOnly)])
    expect(await written(consent.env)).toMatchObject({ revision: 3, view: { grants: ["computer:read"] } })
  })

  test("#when a change cannot be written #then the wider file is gone and the host is told", async () => {
    const consent = await handOverConsent(allowed, await runtimeDir())
    const { path } = await written(consent.env)
    await chmod(dirname(path), 0o755)
    await expect(consent.update(readOnly)).rejects.toThrow()
    expect(await readdir(dirname(path))).toEqual([])
  })

  test("#when the engine has ended #then nothing is left and a late change brings nothing back", async () => {
    const root = await runtimeDir()
    const consent = await handOverConsent(allowed, root)
    await Promise.all([consent.update(readOnly), consent.remove(), consent.update(allowed)])
    expect(await readdir(root)).toEqual([])
  })

  test("#when the user has no runtime directory #then the engine can still be started and is told nothing", async () => {
    const missing = join(await runtimeDir(), "missing")
    const consent = await handOverConsent(allowed, missing)
    expect(consent.env).toEqual({})
    expect(consent.failure).toMatchObject({ code: "ENOENT" })
    await consent.update(allowed)
    await consent.remove()
    expect(await readdir(dirname(missing))).toEqual([])
  })
})

test.skipIf(process.platform !== "win32")(
  "#given Windows #when input is allowed #then no file is written and the engine is told nothing",
  async () => {
    const root = await runtimeDir()
    const consent = await handOverConsent(allowed, root)
    await consent.update(allowed)
    expect(consent.env).toEqual({})
    expect(await readdir(root)).toEqual([])
  },
)
