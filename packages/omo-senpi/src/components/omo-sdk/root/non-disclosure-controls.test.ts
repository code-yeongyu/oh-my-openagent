import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sampleOf } from "../../../../test-support/omo-sdk-sample-input"
import { ROOT_CALLS, type RootCallKey } from "../contract"
import { inputAccepts } from "../contract/validate"
import { assembleOmoSdk } from "../assembly"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import { createThreadSdk } from "../../thread/sdk"
import { startFakeOwner } from "../../../../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../../../../device-service-core/test/local-api/conformance/world.ts"
import {
  CANARIES,
  CANARY_VALUES,
  INPUT_CANARY,
  GATEWAY_STORE,
  canariesIn,
  storeColumnsHolding,
  clearDirectories,
} from "./non-disclosure-canaries"
import { canaryPorts, notFake } from "./non-disclosure-ports"
import { fakeRemote, faultingStore } from "./non-disclosure-thread-ports"
import { REFUSAL_RECORDER, refusedCellsPastTheirRecorder } from "./non-disclosure-recording"

const directories: string[] = []
afterEach(() => clearDirectories(directories))

describe("the non-disclosure scan over the whole root", () => {
  test("#given the scanner #when a canary sits in a value, a key, a nested error and its stack #then each is found (negative control)", () => {
    const planted = {
      value: `x ${CANARIES.accessToken} y`,
      [CANARIES.userCode]: 1,
      nested: [{ error: new Error(`failed with ${CANARIES.privateKey}`) }],
    }
    expect(canariesIn(planted).length).toBeGreaterThanOrEqual(3)
  })

  test("#given a refused cell that reaches a port other than the custody recorder #when the reach rule reads the touches #then that cell is named (negative control)", () => {
    const reached = [
      { key: "account.signOut", port: REFUSAL_RECORDER },
      { key: "account.signOut", port: "ports.accountSession.session.logout" },
      { key: "account.forget", port: REFUSAL_RECORDER },
      { key: "account.whoami", port: "ports.session.request" },
    ]
    expect(refusedCellsPastTheirRecorder(["account.signOut", "account.forget"], reached)).toEqual(["account.signOut"])
  })

  test("#given the scan's ports with one left at its default #then the scan refuses to run, naming it (control)", () => {
    const home = mkdtempSync(join(tmpdir(), "non-disclosure-default-port-"))
    directories.push(home)
    const { remote: _remote, ...withoutRemote } = canaryPorts(true, home)
    expect(notFake(withoutRemote)).toEqual(["remote"])
    expect(notFake({ ...withoutRemote, remote: fakeRemote(true) as RemoteThreadSurface })).toEqual(["remote"])
    expect(notFake(canaryPorts(true, home))).toEqual([])
  })

  test("#given a store holding canaries in two tables #when it is read column by column #then each column is named (negative control)", () => {
    const home = mkdtempSync(join(tmpdir(), "non-disclosure-store-"))
    directories.push(home)
    const path = join(home, GATEWAY_STORE)
    const db = new Database(path)
    db.run("CREATE TABLE deliveries (body TEXT, sender TEXT)")
    db.run("CREATE TABLE receipts (result TEXT)")
    db.query("INSERT INTO deliveries VALUES (?, ?)").run(`hi ${INPUT_CANARY}`, "s")
    db.query("INSERT INTO receipts VALUES (?)").run(`echo ${INPUT_CANARY} ${CANARIES.accessToken}`)
    db.close()
    expect(storeColumnsHolding(path, [INPUT_CANARY]).toSorted()).toEqual(["deliveries.body", "receipts.result"])
    expect(storeColumnsHolding(path, CANARY_VALUES)).toEqual(["receipts.result"])
  })

  // The shipped thread facade's store extension operations answer an unexpected store failure with fixed text (the
  // thread core's own mapping); the store's exception never reaches the caller.
  test("#given the shipped thread facade and a failing store #when it registers a store extension #then no canary reaches the caller", async () => {
    const home = mkdtempSync(join(tmpdir(), "non-disclosure-facade-"))
    directories.push(home)
    const facade = createThreadSdk({ agentDir: home, cwd: home, uid: 501, user: "scan", store: faultingStore() })
    const extension = {
      name: "x",
      migrations: [["create table t (id)"]],
      moduleUrl: "file:///tmp/x.js",
      sessionCallable: [],
    }
    const settled = await facade.registerStoreExtension(extension as never).then(
      (answer) => answer,
      (error: unknown) => error,
    )
    expect(settled).toMatchObject({ kind: "refused", code: "internal_error" })
    expect(canariesIn(settled)).toEqual([])
  })

  test("#given every call of the root #when the driver builds its inputs #then both pass the call's schema, so the scan is never refused for its input", () => {
    const keys = Object.keys(ROOT_CALLS) as RootCallKey[]
    const refused = keys.flatMap((key) =>
      [true, false].flatMap((optional) =>
        inputAccepts(key, sampleOf(ROOT_CALLS[key].input as never, INPUT_CANARY, "", optional))
          ? []
          : [`${key}${optional ? "" : " (required only)"}`],
      ),
    )
    expect(refused).toEqual([])
    // Control: the old one-bag driver input is refused by a closed schema, which is the quiet pass this guards against.
    expect(keys.some((key) => !inputAccepts(key, { thread: "t-1", message: "m", name: "n", id: "d-1" }))).toBe(true)
  })
})

// Positive controls (LEAD ruling on t72y's note): a canary in a field the answer DOES carry is found, one per port family,
// so the scan's zero above is evidence and not a blind matcher. The roster's label is what devices.list returns as name.
describe("the scan finds a canary that rides a field the answer carries", () => {
  const CARRIED = "CANARY-carried-9e21"
  const signedIn = { device: { id: "dev-1", name: "laptop" }, accessToken: "t" }
  const sessionRoot = (stateDir: string) =>
    assembleOmoSdk(
      {
        env: { OMO_SERVICE_API_URL: "https://accounts.example.test", OMO_DEVICE_SERVICE_STATE_DIR: stateDir },
        cwd: tmpdir(),
        principal: { kind: "session", session_id: "s-1" },
        ports: {
          desktopLaunch: () => false,
          credentialStore: { read: async () => signedIn as never },
          session: {
            accessToken: async () => "t",
            request: (async (path: string, init?: { method?: string }) => {
              if (path === "/v1/me") return { user: { email: CARRIED }, account: { id: "acct-1" } }
              if (path === "/v1/devices") return { devices: [{ id: "dev-2", name: CARRIED, revokedAt: null }] }
              if (init?.method === "PATCH") return { id: "dev-2", name: CARRIED, revokedAt: null }
              throw new Error(`unexpected ${path}`)
            }) as never,
          },
        },
      },
      {},
    )
  const found = (answer: unknown) => canariesIn(answer, "$", new Set(), [CARRIED])

  test("#given the carried field of each port family holds a canary #when a session calls it #then the scan finds it in the answer", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "la-"))
    const world = defaultWorld()
    const owner = await startFakeOwner({
      stateDir,
      world: { ...world, devices: world.devices.map((device) => ({ ...device, label: CARRIED })) },
    })
    try {
      const root = sessionRoot(stateDir)
      expect(found(await root.devices.list({}))).not.toEqual([])
      expect(found(await root.account.devices({}))).not.toEqual([])
      expect(found(await root.devices.rename({ id: "dev-2", name: "studio" }))).not.toEqual([])
      expect(found(await root.account.whoami({}))).not.toEqual([])
      root.close()
    } finally {
      await owner.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

// A root given an env that names no home and no device-service state dir has no device service (#15214): devices.list and
// deviceService.status refuse no_home before any port or socket, and that refusal carries nothing of the env it was given.
describe("the root's no_home refusal", () => {
  test("#given an env with canaries and no home #when the device reads run #then each answers no_home carrying no canary and touching no port", async () => {
    const touched: string[] = []
    const env = { OMO_SERVICE_API_URL: "https://accounts.example.test", OMO_CANARY_TOKEN: "CANARY-no-home-env" }
    const root = assembleOmoSdk(
      {
        env,
        cwd: tmpdir(),
        agentDir: tmpdir(),
        ports: {
          desktopLaunch: () => false,
          credentialStore: {
            read: async () =>
              ({ device: { id: "dev-1", name: "laptop" }, accessToken: "CANARY-no-home-token" }) as never,
          },
          deviceServiceStatus: async () => {
            touched.push("deviceServiceStatus")
            throw new Error("CANARY-no-home-port")
          },
        },
      },
      {},
    )
    try {
      for (const answer of [await root.devices.list(), await root.deviceService.status()]) {
        expect(answer).toMatchObject({
          kind: "error",
          error: { code: "device_service_unavailable", details: { code: "no_home" } },
        })
        expect(JSON.stringify(answer)).not.toMatch(/CANARY|\/tmp|\/home\//)
      }
      expect(touched).toEqual([])
    } finally {
      await root.dispose()
    }
  })
})
