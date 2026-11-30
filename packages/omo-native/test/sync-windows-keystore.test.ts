import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { generateDeviceKeys } from "../../account-core/src/device-keys.ts"
import { createCredentialStore } from "../../account-core/src/keystore.ts"
import { deviceKeyringFromMaterial } from "../../memory-core/src/sync/account/device-keyring.ts"
import {
  type ChainWireServer,
  startChainWireServer,
} from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import { pinnedDir } from "../../memory-core/src/sync/account/testing/two-members.test-support.ts"
import {
  createWorld,
  type Device,
  freshStateDir,
  removeWorldStateDirs,
} from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import { contextOver, deviceSection, memberEngine, rootOver, until } from "./sdk-sync-dod.test-support"

// Windows as a memory-sync device (#11029, the CLI half): the native CLI keeps its sign-in, the sync private keys
// included, in the Windows Credential Manager (account-core createCredentialStore over Bun.secrets). A device whose
// keys went through that store, read back as sync-context.ts reads them, joins through the omo SDK root's sync.enable
// with the production pairing ceremony, and one memory syncs each way with the owner. Runs on the windows-latest CI
// leg only: the store under test exists only there.

const servers: ChainWireServer[] = []
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

const NOTE = (text: string) => `---\ndescription: windows sync\n---\n${text}\n`
const base64url = (base64: string): string => Buffer.from(base64, "base64").toString("base64url")

/** A sign-in written to and read back from the Windows Credential Manager, then turned into the sync keyring. */
async function credentialManagerDevice(): Promise<Device> {
  const store = createCredentialStore(`https://windows-sync-${randomUUID()}.example.test`, { platform: "win32" })
  closers.push(() => store.clear())
  const keys = generateDeviceKeys()
  await store.write({
    accessToken: "windows-sync-test-access",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshToken: "windows-sync-test-refresh",
    device: { id: "windows-sync-test-device", name: "Windows sync test" },
    ...keys.private,
  })
  const stored = await store.read()
  if (stored === null) throw new Error("the Windows Credential Manager lost the sign-in it just stored")
  expect(stored.signingPrivateKey).toBe(keys.private.signingPrivateKey)
  expect(stored.sealingPrivateKey).toBe(keys.private.sealingPrivateKey)
  const keyring = await deviceKeyringFromMaterial({
    signingPrivatePkcs8: base64url(stored.signingPrivateKey),
    sealingPrivatePkcs8: base64url(stored.sealingPrivateKey),
  })
  const publicKeys = keyring.publicKeys()
  return {
    keyring,
    principal: {
      kind: "device",
      id: keyring.principal().id,
      signing_public_key: publicKeys.signing,
      sealing_public_key: publicKeys.sealing,
    },
  }
}

describe.skipIf(process.platform !== "win32")("a Windows device whose sign-in lives in the Credential Manager", () => {
  test("#given the sync keys stored through the Windows Credential Manager #when the device joins through sync.enable #then a memory syncs both ways with the owner", async () => {
    const world = await createWorld("acct-win-credential-manager")
    const server = startChainWireServer(world.account, world.server.chain(world.account))
    servers.push(server)
    const device = await credentialManagerDevice()
    const devicePins = freshStateDir()
    const root = rootOver(async () => contextOver(server, world, device, devicePins))
    const ownerContext = contextOver(server, world, world.owner, await pinnedDir(world))
    const owner = rootOver(async () => ownerContext)

    const shown: string[] = []
    const approval = until(() => server.pending()[0], "the Windows device's pending pairing").then(async () => {
      const ready = await owner.sync.approve({})
      if (ready.kind !== "ok") throw new Error(`sync.approve answered ${JSON.stringify(ready)}`)
      await until(() => shown[0], "the Windows device's code")
      expect(ready.value.code).toBe(shown[0] ?? "")
      return owner.sync.confirmApproval({ token: ready.value.token, accept: true })
    })
    const enabled = await root.sync.enable({
      confirm: async () => true,
      onCode: async (code) => {
        shown.push(code)
      },
    })
    expect(await approval).toMatchObject({ kind: "ok" })
    expect(enabled).toMatchObject({ kind: "ok", value: { enabled: true } })
    expect(await deviceSection(root)).toEqual({ ok: true, joined: true, switch: "on" })

    await ownerContext.pairing.setAccountSync(true)
    await ownerContext.pairing.setDeviceSync(ownerContext.serviceDeviceId, true)
    const ownerEngine = await memberEngine(closers, server, world, world.owner, ownerContext.pinDir)
    const windowsEngine = await memberEngine(closers, server, world, device, devicePins)

    await writeFile(join(ownerEngine.repo, "from-owner.md"), NOTE("written on the owner"))
    await ownerEngine.sync.engine.runCycle()
    await windowsEngine.sync.engine.runCycle()
    expect(await readFile(join(windowsEngine.repo, "from-owner.md"), "utf8")).toBe(NOTE("written on the owner"))

    await writeFile(join(windowsEngine.repo, "from-windows.md"), NOTE("written on windows"))
    await windowsEngine.sync.engine.runCycle()
    await ownerEngine.sync.engine.runCycle()
    expect(await readFile(join(ownerEngine.repo, "from-windows.md"), "utf8")).toBe(NOTE("written on windows"))
  })
})
