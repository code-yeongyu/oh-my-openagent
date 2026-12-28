import type { UserCode } from "../account/types"
import {
  eventsOf,
  type RefusalTable,
  refusalFrom,
  type SignedInEvent,
  type SignInEvent,
  TARGET_REFUSALS,
} from "./events"
import { StepRefusal } from "./outcome"
import { remoteCommand, SIGN_IN_EXITED, writeOptionsCommand } from "./remote"
import type { TargetSession } from "./target-session"

const SIGN_IN_POLL_MS = 1_000
// The device code lives 600 s on the service; the sign-in verb answers approval_expired by then. Past this the target's
// sign-in is stopped and the enrollment refused, so a target that stopped writing cannot hold the call forever.
const SIGN_IN_DEADLINE_MS = 660_000

const CODE_REFUSALS: RefusalTable = {
  ...TARGET_REFUSALS,
  approval_expired: ["approval_expired", "the code expired before it was approved", "enroll again for a new code"],
  approval_denied: ["approval_denied", "the sign-in was denied", "enroll again if that was a mistake"],
  device_limit: [
    "device_limit",
    "the account has reached its device limit",
    "remove a device the account no longer uses, then enroll again",
  ],
  machine_exists: [
    "machine_exists",
    "the target machine already has a device on this account",
    "enroll again with replace: true to replace it",
  ],
}

export type CodeSignIn = { readonly event: SignedInEvent; readonly workDirLeft: boolean }

/**
 * The device-code route: the sign-in runs in a work dir that only the target user can read, its options arrive there
 * through stdin, it writes one JSON event per line, and enroll reads those lines until the verb's answer, handing the
 * code to onUserCode once.
 */
export async function signInWithCode(
  session: TargetSession,
  options: string,
  onUserCode: (code: UserCode) => void | Promise<void>,
): Promise<CodeSignIn> {
  const { target, ports, api } = session
  const made = await session.run({ kind: "work_dir" })
  const dir = made.lines[0]
  if (made.exit.code !== 0 || dir === undefined)
    throw new StepRefusal(
      "internal_error",
      "the target could not make a private work directory",
      "check the target's temporary directory, then enroll again",
    )
  let event: SignInEvent | undefined
  let workDirLeft = false
  try {
    await session.exec(writeOptionsCommand(dir), { stdin: options })
    await session.reached(() => target.spawn(remoteCommand({ kind: "sign_in", origin: api, dir })))
    const deadline = ports.clock.now() + SIGN_IN_DEADLINE_MS
    let shown = false
    for (;;) {
      const poll = await session.run({ kind: "sign_in_poll", dir })
      for (const parsed of eventsOf(poll.lines)) {
        if (parsed.event === "code" && !shown) {
          shown = true
          const { event: _event, ...code } = parsed
          await onUserCode(code satisfies UserCode)
        } else if (parsed.event === "signed_in" || parsed.event === "refused") event = parsed
      }
      if (event !== undefined || poll.lines.includes(SIGN_IN_EXITED)) break
      if (ports.clock.now() >= deadline)
        throw new StepRefusal("approval_expired", "the code was not approved in time", "enroll again for a new code")
      session.begin("sign_in")
      await ports.clock.sleep(SIGN_IN_POLL_MS, session.signal)
    }
  } finally {
    // The work dir holds the user code until it is removed; a target that cannot be reached for this leaves it, and
    // the step says so instead of the cleanup's failure replacing the sign-in's answer.
    const cleaned = await target.exec(remoteCommand({ kind: "clean_up", dir })).then(
      (result) => result.exitCode === 0,
      () => false,
    )
    if (!cleaned) workDirLeft = true
  }
  if (event === undefined)
    throw new StepRefusal("internal_error", "the target's sign-in ended without an answer", "enroll again")
  if (event.event === "refused") {
    const refused = refusalFrom(event, CODE_REFUSALS)
    const devices = event.code === "device_limit" ? event.details?.["devices"] : undefined
    if (devices === undefined) throw refused
    throw new StepRefusal(refused.code, refused.reason, refused.nextAction, { devices })
  }
  if (event.event !== "signed_in") throw new StepRefusal("internal_error", "unexpected sign-in answer", "enroll again")
  return { event, workDirLeft }
}
