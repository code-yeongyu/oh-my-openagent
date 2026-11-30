import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { initializeDeviceKeyring, loadDeviceKeyring } from "../../account-core/src/keyring/keyring.ts"
import { createOsKeyStore, type SecretApi } from "../../account-core/src/keyring/keystore.ts"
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

// Windows as a memory-sync device (#11029, the CLI half): a device whose keys live in the Windows keystore (Credential
// Manager through Bun.secrets, or the DPAPI fallback) joins through the omo SDK root's sync.enable with the production
// pairing ceremony, and one memory syncs each way with the owner. Runs on the windows-latest CI leg only: the keystore
// under test exists only there.

const servers: ChainWireServer[] = []
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

const NOTE = (text: string) => `---\ndescription: windows sync\n---\n${text}\n`

type Backend = {
  readonly label: string
  readonly secrets: SecretApi | null | undefined
  readonly remove: (name: string) => Promise<unknown>
}

const backends: readonly Backend[] = [
  {
    label: "Credential Manager (Bun.secrets)",
    secrets: undefined,
    remove: (name) => Bun.secrets.delete({ service: "omo-cli", name }),
  },
  {
    label: "DPAPI",
    secrets: null,
    remove: (name) => rm(join(process.env.LOCALAPPDATA ?? "", "omo", `device-keys-${name}.bin`), { force: true }),
  },
]

async function keystoreDevice(backend: Backend): Promise<Device> {
  const name = `omo-sync-win-test-${randomUUID()}`
  closers.push(() => backend.remove(name))
  const created = await initializeDeviceKeyring(createOsKeyStore(name, "win32", undefined, backend.secrets))
  const keyring = await loadDeviceKeyring(createOsKeyStore(name, "win32", undefined, backend.secrets))
  if (keyring === null) throw new Error(`the ${backend.label} keystore lost the device keys it just stored`)
  expect(keyring.principal()).toEqual(created.principal())
  expect(keyring.publicKeys()).toEqual(created.publicKeys())
  const keys = keyring.publicKeys()
  return {
    keyring,
    principal: {
      kind: "device",
      id: keyring.principal().id,
      signing_public_key: keys.signing,
      sealing_public_key: keys.sealing,
    },
  }
}

describe.skipIf(process.platform !== "win32")("a Windows device whose keys live in the Windows keystore", () => {
  for (const backend of backends) {
    test(`#given device keys stored through ${backend.label} #when the device joins through sync.enable #then a memory syncs both ways with the owner`, async () => {
      const world = await createWorld(`acct-win-${backend.secrets === null ? "dpapi" : "cred"}`)
      const server = startChainWireServer(world.account, world.server.chain(world.account))
      servers.push(server)
      const device = await keystoreDevice(backend)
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
  }
})
