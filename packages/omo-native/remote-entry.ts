import { deviceServiceStateDir } from "../omo-senpi/src/components/remote/index"
import { credentialToHandOver } from "../account-core/src/credential-to-hand-over"
import { createCredentialStore, SESSION_READ_WAIT } from "../account-core/src/keystore"
import { createSession, type Session } from "../account-core/src/session"
import { retireSyncPinOnDiscard } from "../account-core/src/sync-pin-retire"
import { resolveMemoryRoot } from "../memory-core/src/identity/layout"
import { syncPinDir } from "../memory-core/src/sync/pin-dir"
import { accountServiceApi } from "./account-show"
import { canonicalAgentDir } from "./bin/lib/agent-dir.js"
import { cliDeviceServiceHandoff } from "./device-service-handoff"
import { deviceServiceBootstrapSetup, omoBinaryPath, runLoginSetup } from "./remote-bootstrap"
import { backgroundRemote } from "./remote-background-enable"
import type { RemoteVerbDependencies } from "./remote-cli"
import { coldWakeSetup, refreshColdWakeAtLaunch } from "./remote-cold-wake"
import { remoteOptOut } from "./remote-opt-out"
import { localRemoteDependencies } from "./remote-local"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"

// The launchers' `omo remote` entries: the verbs in remote-cli.ts over this device's real service, sign-in and binary.

/**
 * The stored sign-in `omo remote enable` links the device service with. It runs inside enable and the bootstrap, never
 * in front of a person answering a dialog, so it is a session read: it gives up at SESSION_READ_WAIT instead of waiting
 * on an unanswered keychain approval (#11999). `store` carries the OS store seams only; the wait is not the caller's.
 */
export function readLinkCredentials(
  api: string,
  store: Omit<NonNullable<Parameters<typeof createCredentialStore>[1]>, "wait"> = {},
): ReturnType<ReturnType<typeof createCredentialStore>["read"]> {
  return createCredentialStore(api, { ...store, wait: SESSION_READ_WAIT }).read()
}

/** Refreshes the sign-in under the same read deadline as `readLinkCredentials`; a refused one retires its sync pin. */
const linkSession = (api: string): Session => {
  const log = (line: string): void => void process.stderr.write(`${escapeForDisplay(line, { keepLineFeeds: true })}\n`)
  return createSession({
    api,
    store: createCredentialStore(api, { wait: SESSION_READ_WAIT }),
    beforeKeysDiscarded: retireSyncPinOnDiscard({
      pinDir: () => syncPinDir(resolveMemoryRoot(process.env, process.cwd())),
      log,
    }),
    log,
  })
}

/** This device's real service, sign-in, binary and session host unit: what every `omo remote` path runs on. */
export function remoteDependencies(packageRoot?: string): RemoteVerbDependencies {
  const stateDir = deviceServiceStateDir()
  const binaryPath = omoBinaryPath()
  const agentDir = canonicalAgentDir()
  const handoff = (api: string) =>
    cliDeviceServiceHandoff({
      api,
      stateDir,
      log: (line) => process.stderr.write(`${escapeForDisplay(line, { keepLineFeeds: true })}\n`),
    })
  return {
    ...localRemoteDependencies(
      packageRoot,
      async () =>
        (await handoff(accountServiceApi()).machineDevice?.()) ?? { kind: "unknown", reason: "no device reader" },
    ),
    bootstrap: deviceServiceBootstrapSetup({ stateDir, binaryPath, agentDir }),
    coldWake: coldWakeSetup({ binaryPath, agentDir }),
    optOut: remoteOptOut(),
    // Reads the stored credential only when enable or the bootstrap finds a service that holds no device (omo#13602).
    linkDevice: async () => {
      const api = accountServiceApi()
      const stored = await readLinkCredentials(api)
      const credentials = stored === null ? null : await credentialToHandOver(linkSession(api), stored)
      if (credentials === null) return "signed_out"
      await handoff(api).adopt(credentials)
      return "linked"
    },
  }
}

/**
 * A launch of this runtime brings an installed session host unit an older runtime wrote to it (omo#14191). The runtime is
 * the running executable itself, never `OMO_BIN` (#14194 review H1); the launch's agent dir only selects WHICH unit may be
 * refreshed - the one that serves it - and is never written into it (omo#15029).
 */
export const refreshSessionHostUnit = (isOlder: (installedRuntimeVersion: string) => boolean): Promise<void> =>
  refreshColdWakeAtLaunch({ runtime: process.execPath, isOlder, agentDir: canonicalAgentDir() }, (line) =>
    process.stderr.write(`${escapeForDisplay(line, { keepLineFeeds: true })}\n`),
  )

/** The launchers' entry for `omo remote attach`: the engine argv to run in place of this command, or undefined (exit code set). */
export async function runRemoteAttachCommand(
  args: readonly string[],
  packageRoot?: string,
): Promise<readonly string[] | undefined> {
  const { prepareRemoteAttach } = await import("./remote-cli")
  const prepared = await prepareRemoteAttach(remoteDependencies(packageRoot), args.slice(2))
  if (typeof prepared === "number") {
    process.exitCode = prepared
    return undefined
  }
  return prepared.engineArgs
}

// The sign-in suites drive the real `omo login` through the launcher; their in-process preload marks the child so a test
// login never installs or links a device service on the machine running the suite. Nothing a user can set reaches it.
const testSkipKey = Symbol.for("omo.test.skipRemoteLoginSetup")

/**
 * Right after a successful `omo login`: remote sessions switch on and the user is told (omo#13602); a device with no
 * current device service gets it from a detached `omo remote enable` instead of inside the login (omo#13722).
 */
export async function setUpRemoteAfterLogin(): Promise<void> {
  if ((globalThis as Record<symbol, unknown>)[testSkipKey] === true) return
  const dependencies = remoteDependencies()
  await runLoginSetup(dependencies, dependencies.bootstrap, dependencies, backgroundRemote(omoBinaryPath()))
}

/**
 * The same setup for `omo account sign-in`, whose stdout carries JSON lines only: the setup's human lines go to stderr
 * and its outcome is returned for the `signed_in` event.
 */
export async function setUpRemoteAfterSignIn(
  output: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<"on" | "kept_off" | "not_on" | "background"> {
  if ((globalThis as Record<symbol, unknown>)[testSkipKey] === true) return "not_on"
  const dependencies = { ...remoteDependencies(), output }
  return runLoginSetup(dependencies, dependencies.bootstrap, dependencies, backgroundRemote(omoBinaryPath()))
}

/** `packageRoot`: the compiled binary's provisioned runtime directory (its staged `plugin/`); the npm launcher passes nothing. */
export async function runRemoteCommand(args: readonly string[], packageRoot?: string): Promise<void> {
  const { runRemoteVerb } = await import("./remote-cli")
  process.exitCode = await runRemoteVerb(remoteDependencies(packageRoot), args.slice(1))
}
