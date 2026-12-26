import { join } from "node:path"
import type { OmoSdkPorts } from "../options"
import { NODE_CONFIG_FILES } from "../config/files"
import { createGatewayStore } from "../../thread/gateway/store"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import { scanTimers } from "./thread-scan.test-support"
import { CANARIES, failing, failingSync } from "./non-disclosure-canaries"
import { healthyAccountService, healthySignIn, ENROLL_INVITE } from "./non-disclosure-account-inputs"
import { canaryHost, faultingStore, fakeRemote, listingRemote } from "./non-disclosure-thread-ports"
import { running } from "./non-disclosure-recording"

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
  caller: true,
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
} as const satisfies Record<keyof OmoSdkPorts, true>

export function notFake(ports: OmoSdkPorts): string[] {
  return Object.keys(PORT_NAMES).filter((name) => {
    const port: unknown = Reflect.get(ports, name)
    return typeof port !== "object" && typeof port !== "function" ? true : port === null || !FAKES.has(port)
  })
}
export function canaryPorts(fault: boolean, home: string): OmoSdkPorts {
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
        accessSnapshot: async () => null,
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
    // A session root's run context: faulting, each read throws a canary; healthy, the run consumed no delivery.
    caller: {
      callerTurnId: fault ? failingSync(CANARIES.providerKey) : () => undefined,
      callerReplySenders: fault ? failingSync(CANARIES.providerKey) : () => [],
    },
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
    remoteTimers: scanTimers(() => running),
  })
}

export function scanPorts(fault: boolean, home: string): OmoSdkPorts {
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
