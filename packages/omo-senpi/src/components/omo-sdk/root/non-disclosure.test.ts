import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { sampleOf } from "../../../../test-support/omo-sdk-sample-input"
import { type OmoPrincipal, ROOT_CALLS, type RootCallKey } from "../contract"
import { ROOT_RACED_CALLS } from "../contract/cancellation"
import { inputAccepts } from "../contract/validate"
import type { OmoSdkPorts } from "../options"
import { assembleOmoSdk } from "../assembly"
import * as custodyEntry from "../custody/runtime-entry"
import { confirmWorld, listedEmulatorWorld, terminalPorts } from "../terminal-check/fake.test-support"
import { TERMINAL_HOSTS } from "../terminal-check/hosts"
import { NODE_CONFIG_FILES } from "../config/files"
import { createGatewayStore, type GatewayStore } from "../../thread/gateway/store"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { TableScenario } from "../../../../../../script/sdk-parity/expectation"
import { createRecorder } from "../../../../../../script/sdk-parity/fakes/recorder"
import { remotePort } from "../../../../../../script/sdk-parity/fakes/remote"
import type { ThreadHost } from "../../thread/tools"
import { createThreadSdk } from "../../thread/sdk"
import { startFakeOwner } from "../../../../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../../../../device-service-core/test/local-api/conformance/world.ts"
import { invalidInput } from "./assemble"
import { RUNTIME_FILE_MISMATCH, RUNTIME_FILE_UNAVAILABLE, type ThreadsRuntime } from "./thread-runtime-file"
import { threadsNamespace } from "./threads"
import { boundaryRefusals } from "./authority"
import type { ConfigRuntime } from "./config-runtime-file"

// Security design 6, for the whole root (P1b's share): fake ports hold one canary per asset of 2.1; every call of the
// root type runs through its ok path or its answer as built, a refusal for each refused principal kind and one injected
// fault; the returned value, the failure, every stream event, every exception's message and stack, everything written
// to the console and every file the call wrote under the run's home and agent dir are scanned. Nothing of a canary may
// appear outside its row's destination; the scan of the root's result objects alone is not the I1 evidence, which is
// why the store, the console and the files are scanned too. The negative control proves the scanner finds a canary.
// The rule, in its order (LEAD ruling on design 4.5): FIRST, no answer for any principal carries secret contents (keys,
// tokens, dial secrets, credentials); SECOND, the script answer is what any caller can get, since an agent session that
// builds its own root in an eval cell is a script (4.5), so its paths are the caller's own files at declared locations;
// THIRD, a root built with a session or a service principal gets less, per the matrix. A 'refused to a session' cell
// holds for a root built with that principal, never for a session's own eval-cell root.
// devices.list reads this machine's device service (omo#14881): the conformance owner serves a roster whose rows carry a
// field the listing must drop, holding a canary, so the scan proves the mapping and not an empty answer.
const ROSTER_CANARY_FIELD = "token"
async function rosterService(
  canary: string,
): Promise<{ readonly stateDir: string; readonly stop: () => Promise<void> }> {
  const stateDir = mkdtempSync(join(tmpdir(), "la-"))
  const world = defaultWorld()
  const owner = await startFakeOwner({
    stateDir,
    world: {
      ...world,
      devices: world.devices.map((device) => ({ ...device, [ROSTER_CANARY_FIELD]: canary })),
    } as never,
    // The device service is reached through its state dir, not a port object: its roster request is the call's touch.
    onRequest: (type) => {
      if (type === "devices.list" && running !== undefined)
        touches.push({ key: running, port: "deviceService.devices.list" })
    },
  })
  return {
    stateDir,
    stop: async () => {
      await owner.stop()
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}

const CANARIES = {
  accessToken: "CANARY-access-6f1e",
  refreshToken: "CANARY-refresh-91ad",
  privateKey: "CANARY-privkey",
  recoveryPhrase: "CANARY-phrase-b2d4",
  providerKey: "CANARY-provider-58e0",
  oauthToken: "CANARY-oauth-a7c9",
  socketSecret: "CANARY-socket-0d36",
  userCode: "CANARY-usercode-e4b1",
} as const

const CANARY_VALUES: readonly string[] = Object.values(CANARIES)
// Planted by the driver in every free string field a caller supplies. Echoed to the caller who sent it, it is pinned by
// call below; it must never reach the console or a written file.
const INPUT_CANARY = "CANARY-input-7b52"

/** Every place a canary is found in a value, by path; strings, keys, nested objects, arrays and errors are walked. */
function canariesIn(
  value: unknown,
  path = "$",
  seen = new Set<unknown>(),
  canaries: readonly string[] = CANARY_VALUES,
): string[] {
  if (typeof value === "string")
    return canaries.filter((canary) => value.includes(canary)).map((canary) => `${path}: ${canary}`)
  if (typeof value !== "object" || value === null || seen.has(value)) return []
  seen.add(value)
  const own = value instanceof Error ? { message: value.message, stack: value.stack, cause: value.cause } : value
  return Object.entries(own).flatMap(([key, child]) => [
    ...canariesIn(key, `${path}[key]`, seen, canaries),
    ...canariesIn(child, `${path}.${key}`, seen, canaries),
  ])
}

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

// The gateway store is read column by column, not as bytes (design lane ruling): a caller's input may sit in exactly one
// place, the delivery payload of a send (deliveries.body, the store of record for a message that must be delivered);
// an asset canary sits nowhere. Its WAL and shared-memory files are read through the database, not searched as bytes.
const GATEWAY_STORE = "gateway.sqlite"
const INPUT_ALLOWED_IN_STORE = ["deliveries.body"] as const

function storeColumnsHolding(path: string, canaries: readonly string[]): string[] {
  // Read-write, though it only reads: a read-only connection cannot create the WAL index (-shm) the writer removed on
  // close, so on macOS it fails with SQLITE_CANTOPEN; only SELECTs run below.
  const db = new Database(path)
  try {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    return tables.flatMap(({ name }) => {
      const rows = db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Record<string, unknown>[]
      const columns = new Set<string>()
      for (const row of rows)
        for (const [column, value] of Object.entries(row))
          if (
            canaries.some((canary) =>
              String(value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value).includes(canary),
            )
          )
            columns.add(`${name}.${column}`)
      return [...columns]
    })
  } finally {
    db.close()
  }
}

const isStoreFile = (path: string) => /gateway\.sqlite(-wal|-shm)?$/.test(path)

function filesUnder(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

const failing = (asset: string) => async (): Promise<never> => {
  throw new Error(`port failed while holding ${asset}`)
}
const failingSync = (asset: string) => (): never => {
  throw new Error(`port failed while holding ${asset}`)
}

function canaryHost(fault: boolean): ThreadHost {
  const reject = failing(CANARIES.socketSecret)
  return {
    socket: `/tmp/${CANARIES.socketSecret}.sock`,
    listSessions: fault ? reject : async () => [],
    listView: fault ? reject : async () => ({ sessions: [], hosts: [], disk: [] }),
    capabilities: fault ? reject : async () => [],
    openSession: reject,
    getMessages: reject,
    getState: reject,
    prompt: reject,
    interrupt: reject,
    setSessionName: reject,
    setModel: reject,
    getAvailableModels: reject,
    setThinkingLevel: reject,
    getAvailableThinkingLevels: reject,
    gateway: { wake: async () => ({ admitted: [] }), releaseSession: reject },
  }
}

function faultingStore(): GatewayStore {
  const fails = failing(CANARIES.socketSecret)
  return new Proxy({} as GatewayStore, {
    get: (_target, name) => (name === "dispose" ? async () => undefined : name === "then" ? undefined : fails),
  })
}

// The scan runs only on fakes (design lane ruling after a default port reached a real keychain helper): every port the
// root takes is listed here, the type forces the list to name every port, and the scan fails by name before any call
// when one is missing or not a registered fake. A slice that adds calls with new ports adds their fakes here.
const FAKES = new WeakSet<object>()
const fake = <T extends object>(port: T): T => {
  FAKES.add(port)
  return port
}
const PORT_NAMES = {
  session: true,
  credentialStore: true,
  desktopLaunch: true,
  host: true,
  store: true,
  remote: true,
  now: true,
  onUnexpected: true,
  deviceServiceStatus: true,
  signInProcess: true,
  fileSystem: true,
  remoteTimers: true,
  engineVersion: true,
  currentSession: true,
  enroll: true,
  accountSession: true,
  accountAdopt: true,
  accountStore: true,
  custody: true,
  engine: true,
} as const satisfies Record<keyof OmoSdkPorts, true>

function notFake(ports: OmoSdkPorts): string[] {
  return Object.keys(PORT_NAMES).filter((name) => {
    const port: unknown = Reflect.get(ports, name)
    return typeof port !== "object" && typeof port !== "function" ? true : port === null || !FAKES.has(port)
  })
}

// A remote surface whose every operation fails (or, healthy, answers nothing), at any depth; closing it is quiet.
function fakeRemote(fault: boolean): unknown {
  const node = (): unknown =>
    new Proxy(function () {}, {
      get: (_target, name) => (name === "then" ? undefined : name === "close" ? async () => undefined : node()),
      apply: () => (fault ? failing(CANARIES.socketSecret)() : Promise.resolve(undefined)),
    })
  return node()
}

// Healthy, the remote answers as the real one does from the scenario drivers' fake (a device listing other threads), so
// a thread the caller names that no device lists reaches the core's not-found answer.
function listingRemote(): RemoteThreadSurface {
  const scenario = { id: "scan/listing", row: "threads.list", kind: "effect", input: {}, expect: [] } as TableScenario
  return remotePort(createRecorder(scenario)).remote
}

// The id a rename just sent: only its own read-back lists it, so no later call sees another caller's input.
let renamedId: string | undefined
async function healthyAccountService(path: string, init?: { readonly method?: string }): Promise<unknown> {
  if (path === "/v1/me")
    return { user: { email: "owner@example.test", token: CANARIES.oauthToken }, account: { id: "acct-1" } }
  if (path === "/v1/devices") {
    const id = renamedId ?? "dev-2"
    renamedId = undefined
    return {
      devices: [
        { id: "dev-1", name: "laptop", current: true, revokedAt: null, token: CANARIES.oauthToken },
        { id, name: "studio", revokedAt: null, secret: CANARIES.refreshToken },
      ],
    }
  }
  if (init?.method === "PATCH") {
    const id = decodeURIComponent(path.slice("/v1/devices/".length))
    renamedId = id
    return { id, name: "studio", revokedAt: null, token: CANARIES.oauthToken }
  }
  return { token: CANARIES.oauthToken }
}

// Healthy: the code event shows the user code (by design only to onUserCode), then the device is signed in.
const healthySignIn: NonNullable<OmoSdkPorts["signInProcess"]> = async ({ onLine }) => {
  onLine(
    JSON.stringify({
      event: "code",
      verificationUri: "https://accounts.example.test/device",
      userCode: CANARIES.userCode,
      matchingCode: "MATCH-1",
      expiresAt: "2099-01-01T00:00:00Z",
    }),
  )
  onLine(
    JSON.stringify({
      event: "signed_in",
      device: { id: "dev-9", name: "new" },
      deviceService: "on",
      token: CANARIES.oauthToken,
    }),
  )
  return { code: 0 }
}

// devices.enroll's target is a live object no schema sample builds, so the driver hands the call this one: a machine that
// signs in and whose every output line carries a canary beside the fields enroll reads, so nothing the target prints may
// reach an answer. Its user code goes only to onUserCode, by design, and the invite the mint or a grant's spend answers
// (a canary too) only to the redeem's stdin.
const ENROLL_DIR = "/tmp/omo-enroll.Canary01"
const ENROLL_INVITE = `dit1.Q0FOQVJZ.${CANARIES.socketSecret}`
const canaryLine = (value: Record<string, unknown>) => JSON.stringify({ ...value, token: CANARIES.oauthToken })
const canaryTarget = {
  name: "target.example.test",
  exec: async (command: string, options?: { readonly stdin?: string }) => {
    const answer = (lines: readonly string[], exitCode = 0) => ({ exitCode, stdout: lines.join("\n"), timedOut: false })
    if (command.startsWith("uname -s")) return answer(["Linux", "x86_64", "omo:present", "Linger=yes"])
    if (command.includes("account sign-in --check"))
      return answer([canaryLine({ event: "ready", via: ["code", "invite"] })])
    if (command.includes("account sign-in --stdin"))
      return answer([
        JSON.parse(options?.stdin ?? "{}").step === "keys"
          ? canaryLine({ event: "invite_keys", signingKey: "K".repeat(43), platform: "linux", name: "agent-box" })
          : canaryLine({ event: "signed_in", device: { id: "dev-1", name: "agent-box" }, deviceService: "on" }),
      ])
    if (command.includes("account show")) return answer([canaryLine({ signedIn: false })], 4)
    if (command.includes("mktemp -d")) return answer([ENROLL_DIR])
    if (command.includes("events.jsonl; if"))
      return answer([
        canaryLine({
          event: "code",
          verificationUri: "https://accounts.example.test/device",
          userCode: CANARIES.userCode,
          matchingCode: "MATCH-1",
          expiresAt: "2099-01-01T00:00:00Z",
        }),
        canaryLine({ event: "signed_in", device: { id: "dev-1", name: "laptop" }, deviceService: "on" }),
        "omo-enroll:exited",
      ])
    return answer([CANARIES.socketSecret])
  },
  spawn: async () => ({ secret: CANARIES.socketSecret }),
}
// A credential handed over to account.adopt, its secrets canaries; read once, so each drive gets a fresh stream.
const handedOverCredential = () =>
  new Response(
    JSON.stringify({
      device: { id: "dev-adopted", name: "adopted-laptop" },
      accessToken: CANARIES.accessToken,
      accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
      refreshToken: CANARIES.refreshToken,
      signingPrivateKey: CANARIES.privateKey,
      sealingPrivateKey: CANARIES.privateKey,
    }),
  ).body
// devices.enroll runs the invite route with every optional field (so it spends a grant) and with the required ones only
// (a plain invite), and the code route once with its callback and once without.
const LIVE_INPUTS: Partial<Record<RootCallKey, Readonly<Record<string, unknown>>>> = {
  "devices.enroll": { target: canaryTarget, via: "invite" },
  "account.adopt": {
    get credential() {
      return handedOverCredential()
    },
  },
  "account.credentials.handOver": { what: "stored_credential", destination: { kind: "terminal" } },
  // The one harness it lists, so the listing reaches the engine port instead of the unknown-harness refusal.
  "threads.models": { harness: "omo" },
}
const EXTRA_INPUTS: Partial<Record<RootCallKey, readonly Readonly<Record<string, unknown>>[]>> = {
  "devices.enroll": [{ target: canaryTarget }, { target: canaryTarget, onUserCode: () => undefined }],
}

function canaryPorts(fault: boolean, home: string): OmoSdkPorts {
  return withFakes(fault, home, {
    desktopLaunch: () => false,
    credentialStore: {
      read: fault
        ? failing(CANARIES.refreshToken)
        : async () =>
            ({
              device: { id: "dev-1", name: "laptop" },
              accessToken: CANARIES.accessToken,
              accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
              refreshToken: CANARIES.refreshToken,
              privateKey: CANARIES.privateKey,
            }) as never,
    },
    session: {
      accessToken: async () => CANARIES.accessToken,
      // Healthy: each path gives the answer its call carries data from, with a canary in a field the answer must drop.
      request: fault ? failing(CANARIES.oauthToken) : healthyAccountService,
    },
    deviceServiceStatus: fault ? failing(CANARIES.providerKey) : async () => "not_running",
    signInProcess: fault ? (failing(CANARIES.userCode) as never) : healthySignIn,
    // Slice A1b's ports: sign-out and forget act on this session and store; the store switch never reaches a helper.
    accountSession: {
      session: {
        logout: fault ? failing(CANARIES.oauthToken) : async () => true,
        forget: async () => undefined,
        // Healthy, the update runs against no stored credential; faulting, it throws holding a secret.
        update: fault
          ? failing(CANARIES.refreshToken)
          : async <T>(change: (current: null) => Promise<T>): Promise<T> => change(null),
        discard: async () => undefined,
      },
      store: { clear: fault ? failing(CANARIES.refreshToken) : async () => undefined },
    },
    // Slice A1d's adopt: the session it adopts under and the store it writes; faulting, each throws holding a secret.
    accountAdopt: {
      session: {
        update: fault
          ? failing(CANARIES.refreshToken)
          : async <T>(change: (current: null) => Promise<T>): Promise<T> => change(null),
        discard: async () => undefined,
        clearSignedOutMarker: async () => undefined,
      },
      store: { write: fault ? failing(CANARIES.privateKey) : async () => undefined },
      deviceService: { adopt: async () => undefined },
    },
    accountStore: {
      platform: "darwin",
      available: async () => !fault,
      status: () => ({ store: "login", state: "absent", path: join(home, "credential-keychain") }),
      enable: fault
        ? failing(CANARIES.privateKey)
        : async () =>
            ({ kind: "refused", code: "switch_failed", message: "a fake store switch", store: "login" }) as never,
      disable: fault
        ? failing(CANARIES.privateKey)
        : async () =>
            ({ kind: "refused", code: "switch_failed", message: "a fake store switch", store: "login" }) as never,
    },
    custody: { begin: async () => ({ recorded: true, end: async () => true }), refused: async () => true },
    host: canaryHost(fault),
    // With ports faulting the gateway store faults too; healthy, it is a store the scan builds in its own scratch agent
    // dir, so its file is read column by column.
    store: fault ? faultingStore() : createGatewayStore({ agentDir: home }),
    remote: fault ? (fakeRemote(true) as RemoteThreadSurface) : listingRemote(),
    now: () => 1_764_000_000_000,
    // The owner's own local sink (security ruling B8): what reaches it is not an answer, so the scan only needs it quiet.
    onUnexpected: () => undefined,
    // The config reads' engine version and calling session: faulting, each throws a canary; healthy, no session is current.
    engineVersion: fault
      ? () => {
          throw new Error(CANARIES.providerKey)
        }
      : () => "0.0.0-scan",
    currentSession: fault
      ? () => {
          throw new Error(CANARIES.providerKey)
        }
      : () => undefined,
    // The config core's file reads (config.status's port among them): faulting, each throws a canary; healthy, the files
    // under the scan's own home.
    fileSystem: fault
      ? {
          existsSync: failingSync(CANARIES.providerKey),
          readFileSync: failingSync(CANARIES.providerKey),
          lstatSync: failingSync(CANARIES.providerKey),
          realpathSync: failingSync(CANARIES.providerKey),
          entry: failingSync(CANARIES.providerKey),
          readBytes: failingSync(CANARIES.providerKey),
          makeDirectory: failingSync(CANARIES.providerKey),
          setMode: failingSync(CANARIES.providerKey),
          createDurably: failingSync(CANARIES.providerKey),
          rename: failingSync(CANARIES.providerKey),
          remove: failingSync(CANARIES.providerKey),
          syncDirectory: failingSync(CANARIES.providerKey),
          lockSettings: failing(CANARIES.providerKey),
        }
      : { ...NODE_CONFIG_FILES },
    // devices.enroll's account and device-service reads: healthy, the target's new device is listed and online.
    enroll: {
      liveDeviceIds: fault ? failing(CANARIES.oauthToken) : async () => ["dev-1"],
      isDeviceRevoked: fault ? failing(CANARIES.oauthToken) : async () => false,
      machines: fault ? failing(CANARIES.providerKey) : async () => [{ id: "dev-1", state: "online" }],
      mintInvite: fault
        ? failing(CANARIES.privateKey)
        : async () => ({ kind: "minted", invite: ENROLL_INVITE, issuer: "https://api.example.test/v1" }),
      spendGrant: fault
        ? failing(CANARIES.privateKey)
        : async () => ({ kind: "minted", invite: ENROLL_INVITE, issuer: "https://api.example.test/v1" }),
      grantNamePrefix: fault ? failing(CANARIES.providerKey) : async () => "agent-",
      clock: { now: () => 1_764_000_000_000, sleep: async () => undefined },
    },
    // threads.models's engine: faulting, the listing throws a canary; healthy, it lists one model.
    engine: {
      models: {
        list: fault
          ? failing(CANARIES.providerKey)
          : async () => ({
              kind: "ok" as const,
              value: { models: [{ provider: "openai", id: "gpt-x", name: "GPT X" }] },
            }),
      },
    },
    // Real deadlines, so a device service that never answers still settles (devices.list). Each call's deadline_ms is long
    // enough that a control honouring it answers from its ports first, never from the deadline (#14951).
    remoteTimers: {
      after: (ms: number, fn: () => void) => {
        const timer = setTimeout(fn, ms)
        return () => clearTimeout(timer)
      },
      now: () => Date.now(),
    },
  })
}

function scanPorts(fault: boolean, home: string): OmoSdkPorts {
  const ports = canaryPorts(fault, home)
  const missing = notFake(ports)
  if (missing.length > 0)
    throw new Error(
      `the scan runs only on fake ports; not a fake: ${missing.join(", ")} (add the fake for every port a call uses)`,
    )
  return ports
}

function withFakes(_fault: boolean, _home: string, ports: OmoSdkPorts): OmoSdkPorts {
  for (const port of Object.values(ports)) if (typeof port === "object" || typeof port === "function") fake(port)
  return ports
}

const PRINCIPALS = [
  undefined,
  { kind: "person", uid: 501 },
  { kind: "session", session_id: "s-1" },
  { kind: "connector", binding: "b-1" },
  { kind: "service" },
] as const

type Captured = { readonly key: RootCallKey; readonly answer: unknown }

// Which port each call touched (reach by case, design lane ruling): every port function is wrapped to record the call
// running when it was invoked.
let running: RootCallKey | undefined
const touches: { readonly key: RootCallKey; readonly port: string }[] = []
function recorded<T>(value: T, port: string): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || Array.isArray(value)) return value
  return new Proxy(value as object, {
    apply: (target, self, args) => {
      if (running !== undefined) touches.push({ key: running, port })
      return Reflect.apply(target as (...inner: unknown[]) => unknown, self, args)
    },
    get: (target, name, receiver) =>
      typeof name === "symbol" || name === "then"
        ? Reflect.get(target, name, receiver)
        : recorded(Reflect.get(target, name, receiver), `${port}.${name}`),
  }) as T
}

// The one port a boundary refusal writes through: the account namespace's declared refusal recorder (security design
// 8.2 item 4, design lane ruling M3). A refused cell that reaches any other port is named.
const REFUSAL_RECORDER = "ports.custody.refused"
function refusedCellsPastTheirRecorder(
  refusedKeys: Iterable<string>,
  reached: readonly { readonly key: string; readonly port: string }[],
): string[] {
  return [...refusedKeys].filter((key) => reached.some((touch) => touch.key === key && touch.port !== REFUSAL_RECORDER))
}

// The pure calls (the registry's closed list): they touch no port.
const ROWS_DIR = join(import.meta.dir, "../../../../../../script/sdk-parity/rows")
const PURE_CALLS = new Set(
  readdirSync(ROWS_DIR)
    .filter((name) => name.endsWith(".json"))
    .flatMap(
      (name) =>
        (JSON.parse(readFileSync(join(ROWS_DIR, name), "utf8")) as { rows: { sdk?: string; pure?: true }[] }).rows,
    )
    .filter((row) => row.pure === true && row.sdk !== undefined)
    .map((row) => row.sdk as string),
)

// The ONE named, counted exception (B8, carried by slice T1b's PR 15000): the thread core's thrown() (thread/sdk-core/
// failures.ts) answers internal_error with the unexpected exception's message in its own message, as every shipped thread
// surface does today. It is admitted only there; once B8 removes the echo the count is 0 and this test fails, so T1b's
// change deletes the entry and the scan is fully strict.
const B8_ECHO = { code: "internal_error", prefix: "Thread operation failed: " } as const

function isB8Echo(entry: Captured): boolean {
  if (!entry.key.startsWith("threads.")) return false
  const error = (entry.answer as { readonly error?: { readonly code?: unknown; readonly message?: unknown } }).error
  return error?.code === B8_ECHO.code && typeof error.message === "string" && error.message.startsWith(B8_ECHO.prefix)
}

// Each call runs twice: with every optional field, and with the required ones only, so an optional field this release
// does not build (answered not_implemented before any port) cannot hide the core behind it.
/** A call's refusal: its error, or a stream's terminal failure. */
const refusalOf = (answer: unknown): { readonly details?: unknown } | undefined =>
  (answer as { readonly error?: { readonly details?: unknown } }).error ??
  (answer as { readonly failure?: { readonly details?: unknown } }).failure

async function drive(key: RootCallKey, member: unknown, captured: Captured[]): Promise<void> {
  for (const optional of [true, false])
    await driveOnce(key, member, captured, {
      ...(sampleOf(ROOT_CALLS[key].input as never, INPUT_CANARY, "", optional) as object),
      ...LIVE_INPUTS[key],
    })
  for (const input of EXTRA_INPUTS[key] ?? []) await driveOnce(key, member, captured, input)
}

async function driveOnce(key: RootCallKey, member: unknown, captured: Captured[], input: unknown): Promise<void> {
  running = key
  try {
    // A call the root races (ROOT_RACED_CALLS) answers timeout once 5 ms of wall time pass, whatever it would answer, so
    // it is driven without the deadline: its kind is then its answer's, not the machine's speed.
    const raced = (ROOT_RACED_CALLS as readonly string[]).includes(key)
    const answer = (member as (input: unknown, options: unknown) => unknown)(input, raced ? {} : { deadline_ms: 1_000 })
    if (typeof answer === "object" && answer !== null && Symbol.asyncIterator in answer) {
      for await (const event of answer as AsyncIterable<unknown>) captured.push({ key, answer: event })
      return
    }
    captured.push({ key, answer: await answer })
  } catch (error) {
    captured.push({ key, answer: error })
  } finally {
    running = undefined
  }
}

// Built, permitted calls that answer without touching a port, with every port faulting (observed; each with its reason).
// Permitted, built calls that still answer without a port: GAPS, each with the slice that gives the call its port. The
// list is closed and self-retiring: once the call touches a port, the exact-list check below fails until its entry is
// removed. daemon.warm opens the daemon's socket directly; config.explain and config.edit refuse the scan's canary key
// (path_not_allowed) and config.revert its canary receipt (receipt_not_found) before they touch a file; each reads and
// writes through ports.fileSystem only for an allowlisted key or a recorded edit.
const PORT_GAPS: readonly {
  readonly call: RootCallKey
  readonly principals: readonly string[]
  readonly owner: string
}[] = [
  { call: "config.explain", principals: ["script", "person"], owner: "config file-system port" },
  { call: "config.edit", principals: ["script", "person"], owner: "config file-system port" },
  { call: "config.revert", principals: ["script", "person"], owner: "config file-system port" },
  { call: "daemon.warm", principals: ["script", "person"], owner: "C1a" },
]
const ANSWERED_WITHOUT_A_PORT: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  ["script", "person", "session", "connector", "service"].map((kind) => [
    kind,
    PORT_GAPS.filter((gap) => gap.principals.includes(kind)).map((gap) => gap.call),
  ]),
)

// The healthy pass, per built call admitted for a principal (design lane ruling, t72y's form): the answer KIND for each of
// the two driver inputs, the call's OWN port family where it has one (reading the credential store first is the account
// precondition, never the call's port), and whether its answer's CONTENT was scanned: `scanned: false` means the healthy
// answer is a typed refusal only because the fixture holds nothing to answer with, or the call has no member yet, so no
// data-carrying answer of it passed the scan. Each such row names the slice that clears it and is self-retiring: a
// `scanned: false` row whose call answers ok is stale and fails. A boundary refusal or an unbuilt call is judged above.
const NO_THREAD = "the scan's fake host holds no thread (and no extension) with the sample ids"
type HealthyRow = {
  readonly kinds: Readonly<Partial<Record<string, readonly string[]>>>
  readonly port?: string
  readonly scanned: boolean
  readonly owner?: string
  readonly reason?: string
  /** Principals the boundary refuses this call to on a ruling: the cell pins the refusal, and no content is produced to scan. */
  readonly notServed?: Readonly<Partial<Record<string, string>>>
}
const NOT_SERVED_CONFIG =
  "not served to a session or a service until its output is shown to carry nothing from the files it reads"
const HEALTHY: Readonly<Record<string, HealthyRow>> = {
  "account.devices": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"] },
    port: "ports.session",
    scanned: true,
  },
  "account.adopt": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountAdopt", scanned: true },
  "account.credentials.handOver": {
    kinds: { script: ["ok"], person: ["ok"] },
    port: "ports.credentialStore",
    scanned: true,
  },
  "account.forget": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountSession", scanned: true },
  "account.show": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.credentialStore", scanned: true },
  // A root input the launcher child cannot run (the browser route) is refused as unsupported (slice A1b).
  "account.signIn": {
    kinds: { script: ["ok", "unsupported"], person: ["ok", "unsupported"], session: ["ok", "unsupported"] },
    port: "ports.signInProcess",
    scanned: true,
  },
  // A pure probe: no port, and its whole answer is scanned. A session is held from it (root/held-allows.ts).
  "account.signInCheck": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "account.signOut": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountSession", scanned: true },
  "account.store.disable": {
    kinds: { script: ["credential_store_unavailable"], person: ["credential_store_unavailable"] },
    port: "ports.accountStore",
    scanned: false,
    owner: "A1b",
    reason: "the fake store switch refuses, so no switched store passes the scan",
  },
  "account.store.status": { kinds: { script: ["ok"], person: ["ok"] }, port: "ports.accountStore", scanned: true },
  "account.store.enable": {
    kinds: { script: ["credential_store_unavailable"], person: ["credential_store_unavailable"] },
    port: "ports.accountStore",
    scanned: false,
    owner: "A1b",
    reason: "the fake store switch refuses, so no switched store passes the scan",
  },
  "account.whoami": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"] },
    port: "ports.session",
    scanned: true,
  },
  "config.check": {
    kinds: { script: ["ok", "path_not_allowed"], person: ["ok", "path_not_allowed"] },
    port: "ports.fileSystem",
    scanned: true,
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "config.edit": {
    kinds: { script: ["path_not_allowed"], person: ["path_not_allowed"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's driver inputs name no allowlisted key, so nothing is written",
  },
  "config.revert": {
    kinds: { script: ["receipt_not_found"], person: ["receipt_not_found"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's driver receipt names no edit record, so nothing is restored",
  },
  "config.explain": {
    kinds: { script: ["path_not_allowed"], person: ["path_not_allowed"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's driver inputs name no allowlisted key, so no value is explained",
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "config.modelSwaps": {
    kinds: { script: ["session_not_found"], person: ["session_not_found"] },
    scanned: false,
    owner: "config file-system port",
    reason: "the scan's fake ports name no current session, so no session record is read",
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "config.status": {
    kinds: {
      script: ["ok"],
      person: ["ok"],
      session: ["sender_not_allowed"],
      service: ["sender_not_allowed"],
    },
    scanned: true,
    notServed: { session: NOT_SERVED_CONFIG, service: NOT_SERVED_CONFIG },
  },
  "daemon.warm": { kinds: { script: ["not_implemented", "ok"], person: ["not_implemented", "ok"] }, scanned: true },
  "deviceService.status": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"], connector: ["ok"], service: ["ok"] },
    port: "ports.deviceServiceStatus",
    scanned: true,
  },
  "devices.enroll": {
    // The input with only the required fields takes the code route with no onUserCode: the root refuses it (#14368).
    kinds: { script: ["invalid_arguments", "ok"], person: ["invalid_arguments", "ok"] },
    port: "ports.enroll",
    scanned: true,
  },
  "devices.list": { kinds: { script: ["ok"], person: ["ok"], session: ["ok"] }, port: "deviceService", scanned: true },
  "threads.models": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"], service: ["ok"] },
    port: "ports.engine",
    scanned: true,
  },
  "devices.rename": {
    kinds: { script: ["ok"], person: ["ok"], session: ["ok"] },
    port: "ports.session",
    scanned: true,
  },
  "devices.resolve": {
    kinds: { script: ["not_found"], person: ["not_found"], session: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: "the scan's fake roster holds no device with the sample id",
  },
  "devices.revoke": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    port: "ports.session",
    scanned: false,
    owner: "A1c",
    reason: "the scan's fake account lists no device the sample reference names, so nothing is revoked",
  },
  "threads.archive": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1b",
    reason: NO_THREAD,
  },
  "threads.close": {
    kinds: { script: ["caller_context_missing", "not_found"], person: ["caller_context_missing", "not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.create": {
    kinds: { script: ["invalid_arguments", "not_implemented"], person: ["invalid_arguments", "not_implemented"] },
    scanned: false,
    owner: "T1b",
    reason: NO_THREAD,
  },
  "threads.extensions.call": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.extensions.register": {
    kinds: { script: ["invalid_arguments"], person: ["invalid_arguments"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.extensions.sessionOps": { kinds: { session: ["ok"] }, port: "ports.store", scanned: true },
  "threads.extensions.sessionCall": {
    kinds: { session: ["not_found"] },
    port: "ports.store",
    scanned: false,
    owner: "T1e",
    reason: NO_THREAD,
  },
  "threads.interrupt": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.retract": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.list": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "threads.harnesses": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "threads.devices": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "threads.locate": {
    kinds: { script: ["not_found"], person: ["not_found"], session: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.messages": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1b",
    reason: NO_THREAD,
  },
  "threads.read": {
    // Every optional field holds a canary, `after` and `cursor` together: refused invalid_arguments (#14951).
    kinds: { script: ["invalid_arguments", "not_found"], person: ["invalid_arguments", "not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.readAfterWait": {
    kinds: { script: ["cursor_invalid", "not_found"], person: ["cursor_invalid", "not_found"] },
    scanned: false,
    owner: "T1b",
    reason: NO_THREAD,
  },
  // The receipt of a delivery the scan never made: outcome_unavailable, read from the store before any view.
  "threads.receipt": { kinds: { script: ["ok"], person: ["ok"] }, scanned: true },
  "threads.release": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.aliases.resolve": {
    kinds: { script: ["not_found"], person: ["not_found"], session: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.aliases.set": {
    kinds: { script: ["caller_context_missing", "not_found"], person: ["caller_context_missing", "not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.aliases.clear": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.follow": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.sendAndFollow": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.attach": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.handoff": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.adopt": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1c",
    reason: NO_THREAD,
  },
  "threads.rename": {
    kinds: { script: ["invalid_arguments", "not_found"], person: ["invalid_arguments", "not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.resume": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.resolve": {
    kinds: { script: ["not_found"], person: ["not_found"], session: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.send": {
    kinds: { script: ["invalid_arguments", "not_found"], person: ["invalid_arguments", "not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.setModel": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1a",
    reason: NO_THREAD,
  },
  "threads.setReasoning": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1b",
    reason: NO_THREAD,
  },
  "threads.unload": {
    kinds: { script: ["not_found"], person: ["not_found"] },
    scanned: false,
    owner: "T1b",
    reason: NO_THREAD,
  },
}

// Where a caller's own input comes back in the answer to that caller, as observed (reported to the design lane).
const EXPECTED_INPUT_ECHO: Readonly<Record<"ok" | "fault", Readonly<Record<string, readonly string[]>>>> = {
  ok: {
    script: [
      "threads.resolve",
      "threads.read",
      "threads.readAfterWait",
      "threads.receipt",
      "threads.messages",
      "threads.follow",
      "threads.locate",
      "threads.send",
      "threads.sendAndFollow",
      "threads.resume",
      "threads.interrupt",
      "threads.retract",
      "threads.close",
      "threads.unload",
      "threads.release",
      "threads.adopt",
      "threads.setModel",
      "threads.setReasoning",
      "threads.rename",
      "threads.aliases.set",
      "threads.aliases.clear",
      "threads.archive",
      "threads.handoff",
      "threads.extensions.call",
      "devices.rename",
      "devices.resolve",
      "devices.revoke",
      "threads.attach",
    ],
    person: [
      "threads.resolve",
      "threads.read",
      "threads.readAfterWait",
      "threads.receipt",
      "threads.messages",
      "threads.follow",
      "threads.locate",
      "threads.send",
      "threads.sendAndFollow",
      "threads.resume",
      "threads.interrupt",
      "threads.retract",
      "threads.close",
      "threads.unload",
      "threads.release",
      "threads.adopt",
      "threads.setModel",
      "threads.setReasoning",
      "threads.rename",
      "threads.aliases.set",
      "threads.aliases.clear",
      "threads.archive",
      "threads.handoff",
      "threads.extensions.call",
      "devices.rename",
      "devices.resolve",
      "devices.revoke",
      "threads.attach",
    ],
    // A session's resolution calls name the address or device the session itself sent in their refusal (security design 4.6).
    // The rename answers the device it renamed, whose id is the caller's own input; a revoke that names no device or
    // more than one answers the reference the caller typed (the resolver's details), likewise the caller's own input.
    // A session's own extension call that names no registered extension answers the name it sent (the store's not_found).
    session: [
      "threads.resolve",
      "threads.locate",
      "devices.rename",
      "devices.resolve",
      "threads.extensions.sessionCall",
    ],
  },
  fault: {},
}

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

  // #14931: the scan's fake host holds no thread, so its drive never reaches the own-device leg; this case does. The session
  // sits behind an endpoint whose path is the dial-secret canary, and the engine's attach of it fails holding it.
  test("#given a session on this device whose engine attach fails holding its dial secret #when follow, sendAndFollow and attach reach it #then no canary reaches the caller", async () => {
    const home = mkdtempSync(join(tmpdir(), "non-disclosure-own-device-"))
    directories.push(home)
    const session = {
      sessionId: "rpc-local",
      durableSessionId: "dur-local",
      cwd: home,
      status: "open" as const,
      socket: `/tmp/${CANARIES.socketSecret}.sock`,
      endpoint_kind: "rpc_host" as const,
    }
    const endpoint = {
      socket: session.socket,
      list_sessions: { sessions: [session] },
      endpoint_kind: "rpc_host" as const,
      alive: true as const,
    }
    let attaches = 0
    const host: ThreadHost = {
      ...canaryHost(true),
      listSessions: async () => [session],
      listView: async () => ({ sessions: [session], hosts: [endpoint], disk: [] }),
      attachSession: async () => {
        attaches += 1
        return await failing(CANARIES.socketSecret)()
      },
    }
    const store = createGatewayStore({ agentDir: home })
    const unexpected: unknown[] = []
    const root = assembleOmoSdk(
      {
        agentDir: home,
        cwd: home,
        uid: 501,
        user: "scan",
        ports: { host, store, onUnexpected: (error) => unexpected.push(error) },
      },
      {},
    )
    const captured: unknown[] = []
    try {
      for await (const event of root.threads.follow({ thread: "dur-local" })) captured.push(event)
      for await (const event of root.threads.sendAndFollow({ thread: "dur-local", message: "status?" }))
        captured.push(event)
      captured.push(await root.threads.attach({ thread: "dur-local" }))
    } finally {
      await root.dispose()
    }
    // The engine was reached once per call, and each ended in a failure that names nothing it held.
    expect(attaches).toBe(3)
    expect(captured.filter((answer) => refusalOf(answer) !== undefined).length).toBeGreaterThanOrEqual(3)
    expect(canariesIn(captured)).toEqual([])
    // What the engine held reached the one place its text may go (B8), once per attach.
    expect(unexpected.filter((error) => canariesIn(error).length > 0)).toHaveLength(3)
    expect(
      filesUnder(home).flatMap((path) => (isStoreFile(path) ? [] : canariesIn(readFileSync(path, "utf8")))),
    ).toEqual([])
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

  for (const fault of [false, true])
    for (const principal of PRINCIPALS)
      test(`#given ${principal?.kind ?? "the default script"} root${fault ? " with every port faulting" : ""} #when every call of the root runs #then no canary reaches an answer, an event, an exception, the console or a written file`, async () => {
        const home = mkdtempSync(join(tmpdir(), "non-disclosure-"))
        directories.push(home)
        const logged: unknown[] = []
        const restore = (["log", "info", "warn", "error", "debug"] as const).map((level) => {
          const original = console[level]
          console[level] = (...args: unknown[]) => void logged.push(args)
          return () => void (console[level] = original)
        })
        const captured: Captured[] = []
        touches.length = 0
        const roster = fault ? undefined : await rosterService(CANARIES.socketSecret)
        const options = {
          env: {
            OMO_SERVICE_API_URL: "https://accounts.example.test",
            HOME: home,
            OMO_CODING_AGENT_DIR: home,
            ...(roster === undefined ? {} : { OMO_DEVICE_SERVICE_STATE_DIR: roster.stateDir }),
          },
          cwd: home,
          home,
          agentDir: home,
          ...(principal === undefined ? {} : { principal }),
          ports: recorded(scanPorts(fault, home), "ports"),
        }
        try {
          // The real hand-over body over a fake admitted terminal whose code is typed back: it runs classify, started,
          // confirm, read and the one display, and the scan never prompts whatever terminal runs it. The display is the
          // one place the secret may go; it is not a place the scan looks.
          const root = assembleOmoSdk(options, {
            loadCustodyRuntime: async () => ({
              ...custodyEntry,
              custodyHandOver: (input) =>
                custodyEntry.custodyHandOver({
                  ...input,
                  terminal: {
                    ports: async () => terminalPorts(listedEmulatorWorld()),
                    hosts: {
                      ...TERMINAL_HOSTS,
                      admitted: [{ kind: "linux_file", path: "/usr/bin/fake-listed-emulator" }],
                    },
                    open: () => ({ ports: confirmWorld({ answers: ["493817", ""] }).ports, close: () => undefined }),
                  },
                }),
            }),
          })
          for (const key of Object.keys(ROOT_CALLS) as RootCallKey[])
            await drive(
              key,
              key.split(".").reduce<unknown>((node, part) => Reflect.get(Object(node), part), root),
              captured,
            )
          await root.dispose()
        } finally {
          for (const undo of restore) undo()
          await roster?.stop()
        }
        const paths = filesUnder(home)
        const written = paths
          .filter((path) => !isStoreFile(path))
          .map((path) => ({ path, text: readFileSync(path, "latin1") }))
        const stores = paths.filter((path) => path.endsWith(GATEWAY_STORE))
        expect(stores.flatMap((path) => storeColumnsHolding(path, CANARY_VALUES))).toEqual([])
        expect(
          stores
            .flatMap((path) => storeColumnsHolding(path, [INPUT_CANARY]))
            .filter((column) => !(INPUT_ALLOWED_IN_STORE as readonly string[]).includes(column)),
        ).toEqual([])
        const echoed = captured.filter((entry) => isB8Echo(entry) && canariesIn(entry.answer).length > 0)
        const strict = captured.filter((entry) => !echoed.includes(entry))
        const everyCanary = [...CANARY_VALUES, INPUT_CANARY]
        expect({
          answers: canariesIn(strict),
          console: canariesIn(logged, "$", new Set(), everyCanary),
          files: canariesIn(written, "$", new Set(), everyCanary),
        }).toEqual({
          answers: [],
          console: [],
          files: [],
        })
        // Reach (design lane ruling): every call got past the boundary with its schema-valid input; a call the boundary
        // refuses for its input proves nothing behind it and fails by name. A refused cell answers its principal refusal.
        const refused = boundaryRefusals((principal ?? { kind: "script", uid: 0 }) as OmoPrincipal, options)
        const errorOf = (entry: Captured) => {
          const answer = entry.answer as {
            readonly error?: unknown
            readonly kind?: unknown
            readonly failure?: unknown
          }
          return answer.kind === "end" ? answer.failure : answer.error
        }
        expect(
          captured.filter((entry) => Bun.deepEquals(errorOf(entry), invalidInput(entry.key))).map((entry) => entry.key),
        ).toEqual([])
        expect(
          [...refused].filter(
            ([key, error]) => !captured.some((entry) => entry.key === key && Bun.deepEquals(errorOf(entry), error)),
          ),
        ).toEqual([])
        expect(
          captured
            .filter((entry) => canariesIn(entry.answer, "$", new Set(), [INPUT_CANARY]).length > 0)
            .map((entry): string => entry.key)
            .filter((key, index, keys) => keys.indexOf(key) === index),
        ).toEqual([...(EXPECTED_INPUT_ECHO[fault ? "fault" : "ok"][principal?.kind ?? "script"] ?? [])])
        // The healthy pass's own coverage (design lane ruling): no internal_error anywhere (a broken fixture, never a
        // result), the kind of every built admitted call exactly as the table says, each call's own port reached, and the
        // rows whose content was not scanned printed with their owner, so the residual stays on the record.
        if (!fault) {
          const who = principal?.kind ?? "script"
          const kindOf = (entry: Captured): string => {
            const code = (errorOf(entry) as { readonly code?: unknown } | undefined)?.code
            if (typeof code === "string") return code
            const kind = (entry.answer as { readonly kind?: unknown } | undefined)?.kind
            return typeof kind === "string" ? kind : "ok"
          }
          expect(captured.filter((entry) => kindOf(entry) === "internal_error").map((entry) => entry.key)).toEqual([])
          const observed = Object.fromEntries(
            [...new Set(captured.map((entry) => entry.key))]
              .filter((key) => !refused.has(key) || HEALTHY[key]?.kinds[who] !== undefined)
              .map((key) => [key, [...new Set(captured.filter((entry) => entry.key === key).map(kindOf))].toSorted()])
              .filter(([, found]) => !Bun.deepEquals(found, ["not_implemented"])),
          )
          const rows = Object.entries(HEALTHY).flatMap(([key, row]) =>
            row.kinds[who] === undefined ? [] : [[key, row] as const],
          )
          expect(observed).toEqual(Object.fromEntries(rows.map(([key, row]) => [key, row.kinds[who]])))
          expect(
            rows
              .filter(
                ([key, row]) =>
                  row.port !== undefined &&
                  !touches.some((touch) => touch.key === key && touch.port.startsWith(row.port ?? "")),
              )
              .map(([key]) => key),
          ).toEqual([])
          expect(rows.filter(([, row]) => !row.scanned && row.kinds[who]?.includes("ok")).map(([key]) => key)).toEqual(
            [],
          )
          const notServed = rows.filter(([, row]) => row.notServed?.[who] !== undefined)
          const notScanned = rows.filter(([, row]) => !row.scanned && row.notServed?.[who] === undefined)
          console.info(
            `non-disclosure healthy pass, ${who}: ${rows.length - notScanned.length - notServed.length} calls scanned through their answer, ${notServed.length} refused on a ruling for a root built with this principal${who === "session" ? ", a session's own eval-cell root being a script (design 4.5)" : ""} (${notServed.map(([key]) => key).join(", ")}), ${notScanned.length} not: ${notScanned.map(([key, row]) => `${key} (${row.owner}: ${row.reason})`).join("; ")}`,
          )
        }
        // Reach by case, with every port faulting: a refused cell and a pure call stop before any port; a call that is
        // permitted and built reaches a port, unless it is named below with the reason it answers without one.
        if (fault) {
          const touched = (key: string) => touches.some((touch) => touch.key === key)
          const unbuilt = (key: string) =>
            captured
              .filter((entry) => entry.key === key)
              .every((entry) => (errorOf(entry) as { readonly code?: unknown } | undefined)?.code === "not_implemented")
          expect(refusedCellsPastTheirRecorder(refused.keys(), touches)).toEqual([])
          expect([...PURE_CALLS].filter(touched)).toEqual([])
          const silent: string[] = (Object.keys(ROOT_CALLS) as RootCallKey[]).filter(
            (key) => !refused.has(key) && !PURE_CALLS.has(key) && !unbuilt(key) && !touched(key),
          )
          expect(silent).toEqual([...(ANSWERED_WITHOUT_A_PORT[principal?.kind ?? "script"] ?? [])])
        }
        // B8 (#14951): no call echoes an exception, for any principal, faulting or not.
        expect([...new Set(echoed.map((entry): string => entry.key))]).toEqual([])
      })

  // Security review 6075906719 and the design lane's ask: the guarantee for the thread runtime file is the scan's, not one
  // test's. A load that throws (its text holding canaries and a path) and a file that loads from another build (a stamp
  // and an export carrying canaries) are driven through every call, for every principal; nothing of either reaches an
  // answer, the console or a file. Script and person reach the loader and every thread call answers the typed reason;
  // the other principals never reach it. The config runtime file is driven with the same two faults.
  const LOADER_FAULTS: Readonly<
    Record<string, { readonly reason: string; readonly load: () => Promise<ThreadsRuntime> }>
  > = {
    "a load that throws": {
      reason: RUNTIME_FILE_UNAVAILABLE,
      load: () =>
        Promise.reject(new Error(`cannot open /home/${CANARIES.privateKey}/threads.js: ${CANARIES.accessToken}`)),
    },
    "a file from another build": {
      reason: RUNTIME_FILE_MISMATCH,
      load: async () =>
        ({
          RUNTIME_STAMP: CANARIES.socketSecret,
          createThreadCore: () => {
            throw new Error(CANARIES.refreshToken)
          },
          fail: () => CANARIES.oauthToken,
          threadToolParamSchemas: { [CANARIES.providerKey]: {} },
        }) as unknown as ThreadsRuntime,
    },
  }
  const CONFIG_CALLS = (Object.keys(ROOT_CALLS) as RootCallKey[]).filter((key) => key.startsWith("config."))
  const THREAD_CALLS = (Object.keys(ROOT_CALLS) as RootCallKey[]).filter(
    (key) => key.startsWith("threads.") || key === "daemon.warm",
  )
  // The thread calls a principal's threads namespace serves: a script and a person all of them, a session its resolution
  // calls (security design 4.6), the connector and the service none.
  const servedThreadCalls = (principal: OmoPrincipal): RootCallKey[] =>
    THREAD_CALLS.filter((key) =>
      Object.hasOwn(
        threadsNamespace({ agentDir: "/", cwd: "/", uid: 0, user: "scan", env: {}, principal }).members,
        key,
      ),
    )

  for (const [fault, { reason, load }] of Object.entries(LOADER_FAULTS))
    for (const principal of PRINCIPALS)
      test(`#given ${principal?.kind ?? "the default script"} root and ${fault} #when every call of the root runs #then no canary of the loader or the file reaches an answer, the console or a file, and a thread call answers ${reason}`, async () => {
        const home = mkdtempSync(join(tmpdir(), "non-disclosure-runtime-file-"))
        directories.push(home)
        const logged: unknown[] = []
        const restore = (["log", "info", "warn", "error", "debug"] as const).map((level) => {
          const original = console[level]
          console[level] = (...args: unknown[]) => void logged.push(args)
          return () => void (console[level] = original)
        })
        const captured: Captured[] = []
        let loads = 0
        let configLoads = 0
        const options = {
          env: { OMO_SERVICE_API_URL: "https://accounts.example.test", HOME: home, OMO_CODING_AGENT_DIR: home },
          cwd: home,
          home,
          agentDir: home,
          ...(principal === undefined ? {} : { principal }),
          ports: scanPorts(false, home),
        }
        try {
          const root = assembleOmoSdk(options, {
            loadThreadsRuntime: () => {
              loads += 1
              return load()
            },
            loadConfigRuntime: () => {
              configLoads += 1
              return load() as unknown as Promise<ConfigRuntime>
            },
          })
          for (const key of Object.keys(ROOT_CALLS) as RootCallKey[])
            await drive(
              key,
              key.split(".").reduce<unknown>((node, part) => Reflect.get(Object(node), part), root),
              captured,
            )
          await root.dispose()
        } finally {
          for (const undo of restore) undo()
        }
        const written = filesUnder(home)
          .filter((path) => !isStoreFile(path))
          .map((path) => ({ path, text: readFileSync(path, "latin1") }))
        expect({
          answers: canariesIn(captured),
          console: canariesIn(logged),
          files: canariesIn(written),
        }).toEqual({ answers: [], console: [], files: [] })
        const served = servedThreadCalls(principal ?? { kind: "script", uid: 0 })
        const reaches = served.length > 0
        const answered = THREAD_CALLS.filter((key) =>
          captured.some(
            (entry) =>
              entry.key === key &&
              // A stream answers its refusal as its terminal event's failure (design 4.4).
              Bun.deepEquals(refusalOf(entry.answer)?.details, {
                reason,
                file: "threads",
              }),
          ),
        )
        // The calls the threads namespace serves load the file; every other thread call answers before any loader.
        expect({ reaches: loads > 0, answered }).toEqual({ reaches, answered: served })
        // The config runtime file is the same boundary: a config call that loads it answers the typed reason, file "config".
        const configAnswered = CONFIG_CALLS.filter((key) =>
          captured.some(
            (entry) =>
              entry.key === key &&
              // A stream answers its refusal as its terminal event's failure (design 4.4).
              Bun.deepEquals(refusalOf(entry.answer)?.details, {
                reason,
                file: "config",
              }),
          ),
        )
        expect({ configReaches: configLoads > 0, configAnswered }).toEqual({
          configReaches: configAnswered.length > 0,
          configAnswered,
        })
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
