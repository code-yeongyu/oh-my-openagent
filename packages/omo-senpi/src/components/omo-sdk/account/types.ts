// The account namespace's types, alone so a published type can name them without the sign-in and account calls'
// implementation (omo-ai/sdk, #15641).
import type { LiveDevice } from "@oh-my-opencode/account-core/live-device"
import type { OmoResult } from "../result"

export type UserCode = {
  readonly verificationUri: string
  readonly userCode: string
  readonly matchingCode: string
  readonly expiresAt: string
}

export type SignInOptions = {
  /** Called once with the code a person approves; the only place the codes leave the SDK. */
  readonly onUserCode: (code: UserCode) => void | Promise<void>
  readonly deviceName?: string
  /** Replace this machine's earlier device when the account already has one for it. */
  readonly replace?: boolean
  /**
   * The owner confirmed starting over a held uncertain refresh (#13858): omo forgets its own unusable sign-in and signs
   * in again, and refuses `held_by_device_service` while this computer's device service holds the device.
   */
  readonly startOver?: true
  readonly signal?: AbortSignal
}

export type SignedIn = {
  readonly device: { readonly id: string; readonly name: string }
  readonly replacedDeviceId?: string
  readonly deviceService: "on" | "kept_off" | "not_on" | "background"
  /** A custody record could not be written (security design 8.2); the sign-in ran as it always has. */
  readonly audit_unavailable?: true
}

/** One run of `omo account sign-in`, its stdout delivered line by line while it waits for approval. */
export type SignInProcess = (input: {
  readonly args: readonly string[]
  /** One line written to the process's stdin, then closed. */
  readonly stdin: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly onLine: (line: string) => void
  readonly signal: AbortSignal
}) => Promise<{ readonly code: number | null }>

export type WhoAmI = {
  readonly api: string
  readonly device: { readonly id: string; readonly name: string }
  readonly email?: string
  readonly accountId?: string
}

export type AccountApi = {
  readonly whoami: () => Promise<OmoResult<WhoAmI>>
  /**
   * The account's devices as the account service lists them, revoked ones left out and this device `current`: the
   * account view, which alone carries `createdAt`, `machineBound` and `syncing` (`devices.list` is the device service's).
   */
  readonly devices: () => Promise<OmoResult<readonly LiveDevice[]>>
  /** Signs this machine in by device code; the caller shows the code from `onUserCode` to a person who approves it. */
  readonly signIn: (options: SignInOptions) => Promise<OmoResult<SignedIn>>
}
