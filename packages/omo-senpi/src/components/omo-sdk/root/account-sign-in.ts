import type { SignedIn as CoreSignedIn, SignInFailure, SignInRequest } from "@oh-my-opencode/account-core/calls/sign-in"
import type { CallOutcome } from "@oh-my-opencode/account-core/calls/outcome"
import type { Audited, CustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import type { AccountAccess } from "../access"
import type { AccountApi, SignedIn, SignInOptions } from "../account"
import type { CallOptions, OmoFailure, OmoPrincipal, OmoValue, RootCallInput } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type { OmoResult } from "../result"
import type { Expectation } from "../contract/behaviour-changes"
import { launchBlocked } from "./account"
import type { MemberOf } from "./members"
import { admitted, copiedInput, invalidInput } from "./assemble"
import type { AccountRuntime } from "./account-runtime-file"

type RootSignedIn =
  MemberOf<"account.signIn"> extends (...args: never[]) => Promise<OmoValue<infer Value>> ? Value : never
type RootInput = RootCallInput<"account.signIn">
type SignIn = AccountApi["signIn"] & MemberOf<"account.signIn">

/**
 * The sign-in run in this process (security design 5.4), supplied by an entry that can import the launcher's own
 * sign-in dependencies (the omo-ai/sdk entry); an entry without it keeps the shipped launcher child.
 */
export type InProcessSignIn = (
  api: string,
  request: SignInRequest,
  custody: CustodyLog,
) => Promise<CallOutcome<Audited<CoreSignedIn>, SignInFailure> | OmoFailure>

// B4 (security design 10): replace from a session is decided by the behaviour-change table, which the account runtime
// file carries (design amendment 36), so the root and its scenario never disagree and the table stays off the root's own
// file. A file that cannot load answers its refusal: the call is never decided without the table.
async function replaceFromSessionExpectation(
  accountFile: () => Promise<Pick<AccountRuntime, "replaceFromSessionExpectation"> | OmoFailure>,
): Promise<Expectation | OmoFailure> {
  const file = await accountFile()
  return "kind" in file ? file : file.replaceFromSessionExpectation()
}

const isRootInput = (input: SignInOptions | RootInput): input is RootInput => "method" in input

const failed = (
  code: keyof typeof OMO_CODE_REGISTRY,
  message: string,
  details: Record<string, unknown>,
): OmoFailure => ({
  kind: "error",
  error: { code, message, next_action: OMO_CODE_REGISTRY[code].next_action, details },
})

// A refusal's message and next action are the core's own words; the lower layer's error (`cause`) never leaves.
function refusalOf(refused: SignInFailure): OmoFailure {
  // Today's answer to an abort before the commit point, the shipped launcher child's (account/sign-in.ts).
  if (refused.code === "cancelled")
    return {
      kind: "error",
      error: { code: "internal_error", message: "the sign-in was cancelled", next_action: "start a new sign-in" },
    }
  if (refused.code === "accounts_closed")
    return failed("unsupported", "Only the device-code sign-in runs while OmO accounts are closed.", {
      reason: "accounts_closed",
    })
  return {
    kind: "error",
    error: {
      code: refused.code,
      message: refused.message,
      next_action: refused.next_action,
      ...(refused.details === undefined ? {} : { details: refused.details }),
    },
  }
}

const auditNote = (auditUnavailable: true | undefined) =>
  auditUnavailable === true ? { audit_unavailable: true as const } : {}

const shippedService = (outcome: CoreSignedIn["deviceService"]) => (outcome === "not_run" ? "not_on" : outcome)

// One key, two contracts: the shipped `signIn(options)` answers its own shape, and the root's call (slice P1a-s) names a
// method and answers the security design's shape (5.4). Once B4's evidence lands, replace from a session is refused
// before anything runs; until then today's answer holds.
export function accountSignIn(
  account: AccountApi,
  options: {
    readonly access: AccountAccess
    readonly principal: OmoPrincipal
    readonly inProcess?: InProcessSignIn
    readonly custody: CustodyLog
    /** B4's expectation for replace from a session; the behaviour-change table's asserted one unless a test passes it. */
    readonly replaceFromSession?: Expectation
    /** The root's one account runtime file loader, which carries the behaviour-change table. */
    readonly accountFile: () => Promise<Pick<AccountRuntime, "replaceFromSessionExpectation"> | OmoFailure>
  },
): SignIn {
  // A session's sign-in runs only through the shipped launcher child until slice A2a moves the device-service setup
  // into a core the engine imports (script/sdk-parity/child-backed-members.json), whatever the entry supplies.
  const { access, custody } = options
  const inProcess = options.principal.kind === "session" ? undefined : options.inProcess
  const origin = access.origin
  function signIn(options: SignInOptions): Promise<OmoResult<SignedIn>>
  function signIn(input: RootInput, callOptions?: CallOptions): Promise<OmoValue<RootSignedIn>>
  async function signIn(
    input: SignInOptions | RootInput,
    callOptions?: CallOptions,
  ): Promise<OmoResult<SignedIn> | OmoValue<RootSignedIn>> {
    // Bad input answers a refusal and never throws: the boundary copies the caller's object once (review 6075306724),
    // and every check below reads only that copy.
    const copied = await copiedInput("account.signIn", input)
    if (copied === undefined) {
      await custody.refused("account.signIn", "invalid_arguments").catch(() => false)
      return { kind: "error", error: invalidInput("account.signIn") }
    }
    // The copy has the input's own shape (inputShape); a root input is still checked against its schema below.
    const own = copied as SignInOptions | RootInput
    if (own.replace === true && principalIsSession()) {
      const expectation = options.replaceFromSession ?? (await replaceFromSessionExpectation(options.accountFile))
      if ("kind" in expectation) return expectation
      if (expectation.outcome === "refuse") {
        await custody.refused("account.signIn", "sender_not_allowed").catch(() => false)
        return failed("sender_not_allowed", "A session cannot replace this machine's earlier device.", {
          principal: "session",
          change: "B4",
        })
      }
    }
    const blocked = await launchBlocked(access, custody, "account.signIn")
    if (blocked !== undefined) return blocked
    if (!isRootInput(own)) {
      if (inProcess === undefined) return childSignIn(() => account.signIn(own), own.signal)
      const answer = await inProcess(
        origin,
        {
          method: "device_code",
          ...(own.deviceName === undefined ? {} : { deviceName: own.deviceName }),
          onUserCode: own.onUserCode,
          replaceDevice: async () => own.replace === true,
          ...(own.startOver === true ? { startOver: true } : {}),
          ...(own.signal === undefined ? {} : { signal: own.signal }),
        },
        custody,
      )
      if (answer.kind === "error") return answer
      if (answer.kind === "refused") return refusalOf(answer) as OmoResult<SignedIn>
      const { device, replacedDeviceId, deviceService, auditUnavailable } = answer.value
      return {
        kind: "ok",
        value: {
          device,
          ...(replacedDeviceId === undefined ? {} : { replacedDeviceId }),
          deviceService: shippedService(deviceService),
          ...auditNote(auditUnavailable),
        },
      }
    }
    // An input outside the call's schema is refused before anything runs (slice P1b) and recorded like every refusal.
    const given = (await admitted("account.signIn", own)) as RootInput | undefined
    if (given === undefined) {
      await custody.refused("account.signIn", "invalid_arguments").catch(() => false)
      return { kind: "error", error: invalidInput("account.signIn") }
    }
    const signal = given.signal ?? callOptions?.signal
    const onUserCode = (code: { verificationUri: string; userCode: string; matchingCode: string; expiresAt: string }) =>
      given.onUserCode({
        verification_uri: code.verificationUri,
        user_code: code.userCode,
        matching_code: code.matchingCode,
        expires_at: code.expiresAt,
      })
    if (inProcess === undefined) {
      if (given.method !== "device_code" || given.open_browser !== undefined || given.onOpenUrl !== undefined) {
        await custody.refused("account.signIn", "unsupported").catch(() => false)
        return failed(
          "unsupported",
          "This root signs in through the omo launcher, which offers the device code only.",
          {
            reason: "child_backed_sign_in",
          },
        )
      }
      const answer = await childSignIn(
        () =>
          account.signIn({
            onUserCode: onUserCode,
            ...(given.deviceName === undefined ? {} : { deviceName: given.deviceName }),
            ...(given.replace === undefined ? {} : { replace: given.replace }),
            ...(given.startOver === true ? { startOver: true } : {}),
            ...(signal === undefined ? {} : { signal }),
          }),
        signal,
      )
      if (answer.kind === "error") return answer
      const { device, replacedDeviceId, deviceService, audit_unavailable } = answer.value
      return rootValue({ device, replacedDeviceId, deviceService, auditUnavailable: audit_unavailable })
    }
    const { onOpenUrl } = given
    const answer = await inProcess(
      origin,
      {
        method: given.method,
        ...(given.open_browser === undefined ? {} : { openBrowser: given.open_browser }),
        ...(given.deviceName === undefined ? {} : { deviceName: given.deviceName }),
        onUserCode,
        ...(onOpenUrl === undefined
          ? {}
          : {
              onOpenUrl: async (url: string) => {
                await onOpenUrl(url)
                return true
              },
            }),
        replaceDevice: async () => given.replace === true,
        ...(given.startOver === true ? { startOver: true } : {}),
        ...(signal === undefined ? {} : { signal }),
      },
      custody,
    )
    if (answer.kind === "error") return answer
    if (answer.kind === "refused") return refusalOf(answer)
    return rootValue(answer.value)
  }
  // The launcher child writes no custody record (the parent records the call it serves), so the root records it here,
  // and an answer whose started or terminal record could not be written says so, as the in-process sign-in's does.
  async function childSignIn(
    run: () => Promise<OmoResult<SignedIn>>,
    signal: AbortSignal | undefined,
  ): Promise<OmoResult<SignedIn>> {
    const operation = await custody.begin("account.signIn")
    let answer: OmoResult<SignedIn>
    try {
      answer = await run()
    } catch (error) {
      await operation.end("failed", "internal_error")
      throw error
    }
    if (answer.kind !== "ok") {
      if (signal?.aborted === true) await operation.end("cancelled", "cancelled")
      else await operation.end("refused", answer.error.code)
      return answer
    }
    const ended = await operation.end("ok")
    return { kind: "ok", value: { ...answer.value, ...auditNote(operation.recorded && ended ? undefined : true) } }
  }
  function principalIsSession(): boolean {
    return options.principal.kind === "session"
  }
  function rootValue(value: {
    readonly device: { readonly id: string; readonly name: string }
    readonly replacedDeviceId?: string | undefined
    readonly deviceService: CoreSignedIn["deviceService"]
    readonly auditUnavailable?: true | undefined
  }): OmoValue<RootSignedIn> {
    return {
      kind: "ok",
      value: {
        api: origin,
        device: value.device,
        ...(value.replacedDeviceId === undefined ? {} : { replaced_device: value.replacedDeviceId }),
        device_service: value.deviceService,
        ...auditNote(value.auditUnavailable),
      },
    }
  }
  return signIn
}
