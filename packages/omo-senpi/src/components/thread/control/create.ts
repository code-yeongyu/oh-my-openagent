import { lstatSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { basename, dirname, isAbsolute } from "node:path"

import { THREAD_METADATA_MAX_BYTES } from "../gateway/constants"
import { findDiskSessions, toThreadAddressEntries } from "../address-book"
import { checkNameConflict } from "../addressing"
import type {
  ThreadCreateInput,
  ThreadCreatePrompt,
  ThreadCreateResult,
  ThreadSendResult,
  ThreadSummary,
  ThreadToolResult,
} from "../contracts"
import { gatewaySchemaRefusal, threadToolFailure, type ThreadErrorCode, type ThreadToolFailure } from "../errors"
import type { DeliveryTarget } from "../gateway/transport"
import { checkInitialSkills } from "../initial-skills"
import { createdDeviceRow } from "../remote/address-book"
import type { LocalExisting } from "../remote/cross-device"
import { claimCreatedAlias, planCreate, withAlias } from "../remote/lazy-ops"
import { threadLink } from "../thread-link"
import { resolveCallerDurableId } from "../sdk-core/resolution"
import { recordThreadCreator } from "../tools/extension-tools"
import { thisDeviceId } from "../remote/this-device"
import { principalOf } from "../address/principal"
import { resolve } from "../address/lazy"
import {
  addressBook,
  failure,
  noteCause,
  sendAddressBook,
  sendBookFor,
  summary,
  targetSession,
  uncertainFailure,
} from "../tools/internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { openedResult } from "../tools/thread-row"
import { createLaunch } from "./create-launch"
import { createLocalSessionHost, workspaceNote } from "./local-session-host"
import { locateControl } from "./locate"
import { closeThread } from "./operations"
import { unacted } from "./unacted"
import type { PromptStart } from "./prompt-start"
import { controlRefusalOf } from "./port"
import type { ThreadWorktree } from "../worktree/thread-worktree"
import { createdThreadId, type HostedThread, type SessionHost, type SessionOpenOutcome } from "./session-host"
import { recordReopen, retirementOf } from "../retired"

/** The longest untyped rename error kept as `local_name_unavailable_reason`, in code points; longer ones end in an ellipsis. */
const RENAME_REASON_MAX_CHARS = 300

/** A create's first prompt as the one send path takes it. */
export type CreatePromptSend = {
  readonly thread: string
  readonly message: string
  readonly expected_turn_id?: string
  readonly delivery?: ThreadCreateInput["delivery"]
}

/** What a create needs from the surface that runs it (the agent tools or the thread SDK). */
export type CreateContext = {
  /** The call's idempotency key: a new thread on this device is created under an id derived from it (#14060). */
  readonly first?: import("../sdk-core/session/first-prompt").FirstPromptFields | undefined
  readonly operationId: string
  readonly callerId: string
  /** Set when an earlier run under this key failed after it may have made a thread (#14060). */
  readonly retrying?: { readonly error_note: string | null } | undefined
  /** A fresh host view, for finding again a thread this create already made. */
  readonly view: () => Promise<ThreadHostView>
  /** Sends the first prompt to the thread the create made, as the surface's own sender, with the creator's authority. */
  readonly deliverPrompt: (
    current: ThreadHostView,
    target: DeliveryTarget,
    send: CreatePromptSend,
    idempotencyKey: string,
  ) => Promise<ThreadToolResult>
  /** Waits, bounded by the call's budget, for the first prompt's gateway delivery on this device to start a turn. */
  readonly awaitPromptStart: (deliveryId: string) => Promise<PromptStart>
}

/**
 * The one create body (thread_create and the SDK) for a new, an existing or a forked thread, here or on another device
 * (#12884): the shape checks, then placement (the only step that reads the device), then the name checked against the
 * threads the target device sees, then one open through the SessionHost - a created or forked session starting in its
 * creator's approval mode on either device - then the creator record, the alias, and the first prompt. An existing
 * thread that is live already is answered from placement (`deduplicated`), so no second open reaches it anywhere -
 * but its prompt, when one was given, is sent to it and the create answers that delivery (#14335).
 */
export async function createThread(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadCreateInput,
  context: CreateContext,
): Promise<ThreadToolResult> {
  const { operationId, callerId, retrying, view } = context
  const launch = createLaunch(value, options.remote?.permissionPreset?.())
  if ("kind" in launch) return launch
  // #14050: a blank prompt is no first message (the schema's minLength counts spaces); it would open an empty thread.
  if (value.prompt !== undefined && value.prompt.trim() === "")
    return failure(
      "invalid_arguments",
      "prompt is blank, so it is no first message; nothing was created.",
      "Pass the new thread's first message as prompt, or drop prompt and pass name to open an empty named thread.",
      { field: "prompt" },
    )
  const metadataRefused = metadataRefusal(value)
  if (metadataRefused !== undefined) return metadataRefused
  // #14050: a new thread with no first prompt and no name is an empty session nobody asked for; refuse it as data.
  const named = (value.name?.trim() ?? "") !== "" || (value.alias?.trim() ?? "") !== ""
  if (value.thread === undefined && value.fork_from === undefined && value.prompt === undefined && !named)
    return failure(
      "invalid_arguments",
      "thread_create (tool.thread_create() in an eval cell) makes a new thread only with a prompt or a name; neither was given, so nothing was created.",
      "Pass prompt (the new thread's first message) or name, or pass thread to open an existing thread.",
    )
  // #14060: an earlier run under this key failed after it may have made a thread. It is re-run only when the thread
  // the key derives is found: on this device, or (a create on another device) in that device's listing, where the
  // retry finishes it and opens nothing. Otherwise (a host that ignored the derived id, a device that does not list it)
  // a thread may exist that nothing here can find, so the retry is refused as any other uncertain operation is.
  let retriesElsewhere = false
  if (retrying !== undefined) {
    const derived = await existingHere(options, current, createdThreadId(callerId, operationId), callerId)
    retriesElsewhere = derived.kind !== "live" && derived.kind !== "file"
  }
  const stillUncertain = () => uncertainFailure(retrying?.error_note ?? null)
  // #14569: the worktree the first run made on the far device, kept in its uncertain answer, is the adopted thread's own.
  const firstWorktree = keptWorktree(retrying?.error_note)
  // The session the open answered, with its listing key: a first prompt to a thread on another device needs it.
  let opened: HostedThread | undefined
  // #14648: this call opened the session on this device (`madeNew`: its session file too), so it answers for what is left.
  let openedHere: OpenedHere | undefined
  // The alias claim of a local open with a first prompt, run once the prompt shows the create stands (#14648 review M2).
  let deferredAlias: ((recorded: ThreadToolResult) => Promise<ThreadToolResult>) | undefined
  const made = await (async (): Promise<ThreadToolResult> => {
    const skills =
      value.skills === undefined || value.skills.length === 0 ? undefined : checkInitialSkills(value.skills)
    if (skills?.kind === "invalid")
      return failure(
        "invalid_arguments",
        `Not a skill name: ${skills.names.join(", ")}. Pass the names of installed skills, never a path or text.`,
        "Pass skill names as listed by the skill index.",
        { invalid: skills.names },
      )
    const loaded = skills?.kind === "ok" ? skills.names : undefined
    const entries = toThreadAddressEntries(addressBook(options, current))
    const callerCwd = options.callerWorkspaceRoot()
    const plan = await planCreate(options.remote, value, {
      host: createLocalSessionHost(options.host, entries),
      ...(callerCwd.trim() === "" ? {} : { callerCwd }),
      // Decision 0027: an existing thread or a fork source is found by the same resolver every send uses, not by a second ladder.
      locate: async (address, operation) => {
        // #14049: an existing thread whose process exited is still this device's when its session file is here, so
        // the ladder sees the files an id or name names (the send address book), and an id nothing lists is looked
        // up once on every online device of the account (A4.3.3), as a send to that id is.
        const localFor = sendBookFor(options, current)
        const found = await resolve({ remote: options.remote, workspace: callerCwd, book: localFor }, address, {
          operation,
          principal: principalOf(callerId),
          scope: { all_scope: true },
          probe: true,
          ...(options.sessionFileApprovesHere === true ? { file_here: "local" as const } : {}),
        })
        if (found.kind === "error") return { kind: "error", result: { kind: "error", error: found } }
        // A row with no file path (a probe's ended row, a snapshot, a session listed before its file existed) has its
        // file found on its device by placement, whatever its state (#14170); it is never opened by an empty path.
        return found.holder.kind === "device"
          ? { kind: "remote", row: found.holder.row }
          : { kind: "local", address: found.id, accountWide: true }
      },
      existing: (address) => existingHere(options, current, address, callerId),
    })
    if (retriesElsewhere && (plan.kind === "done" || !plan.creates || plan.host.adopt === undefined))
      return stillUncertain()
    if (plan.kind === "done") {
      // Placement only reads: its refusal (a device offline, a thread no device lists) opened and claimed nothing (#14323).
      if (plan.result.kind === "error") return unacted(plan.result)
      // A thread live already answers from placement (deduplicated); its prompt, if any, still goes to it (#14335).
      if (plan.thread !== undefined && plan.result.kind === "ok") opened = plan.thread
      return await withAlias(options.remote, value.alias, plan.result, plan.device)
    }
    // An alias no account holds names the thread on its device instead (#13104); a given name wins.
    // Trimmed like thread_rename's alias-as-name, so " x " and "x" name the thread the same way.
    const name = plan.localAlias === undefined ? value.name : (value.name ?? value.alias?.trim())
    // #14060: a new thread, on this device or another, is created under an id derived from this call's idempotency
    // key, so a create whose reply was lost (the connection closed, or the call's budget ran out, after the host made
    // the session) is found again: on the spot, and by a retry under the same key, which reopens or reuses that thread
    // and admits its prompt once. Another device's host finds it in that device's listing (SessionHost.adopt).
    const createdId = plan.creates ? createdThreadId(callerId, operationId) : undefined
    const earlier =
      createdId === undefined || plan.host.device !== undefined
        ? undefined
        : await existingHere(options, current, createdId, callerId)
    const deduplicated = earlier?.kind === "live" || earlier?.kind === "file"
    // The thread an earlier run made may already carry this name: it is this create's own thread, not a conflict.
    // A reopen checks its name after the open, against every thread but itself (keepName): its own name is no conflict.
    // A reopen on another device sets the name inside the open, so it checks before it, as a create does (#14274 review M1).
    const checksNameBeforeOpen = plan.creates || plan.host.device !== undefined
    if (checksNameBeforeOpen && name !== undefined && !deduplicated) {
      const conflict = checkNameConflict(
        (await plan.host.visible()).filter(
          (thread) => thread.thread_id !== plan.reopenedId && thread.thread_id !== createdId,
        ),
        name,
      )
      if (conflict.kind === "error") return { kind: "error", error: conflict } as ThreadToolResult
    }
    const preset = plan.creates ? launch.permissionPreset : undefined
    // #14274: a reopen keeps the thread's name, or takes the one given. Another device's host sets it on the session it
    // locates (relay-session-host); this device's engine resumes a file without it, so keepName sets it after the open.
    const kept = plan.creates ? undefined : (name ?? plan.previousName)
    const openName = plan.creates ? name : plan.host.device === undefined ? undefined : kept
    const reopened = async (): Promise<SessionOpenOutcome | undefined> => {
      if (createdId === undefined || plan.host.device !== undefined) return undefined
      const found = await existingHere(options, await view(), createdId, callerId)
      if (found.kind === "live") return { kind: "ok", thread: found.thread }
      return found.kind === "file" ? await plan.host.open(fileOpen(found)) : undefined
    }
    // #14648: the registration this open's session makes is told from one an earlier life of it left (the endpoint is
    // cleared at exit, the incarnation stays), so the incarnation before the open is kept.
    const knownId = createdId ?? plan.reopenedId
    const priorIncarnation =
      plan.host.device === undefined && knownId !== undefined
        ? ((await options.store.sessionOwner(knownId))?.incarnation ?? null)
        : null
    // Only a session file this open made new is this call's to remove; a file an earlier run made, found again, is kept.
    let madeNew = false
    // #15002: `kept` is the worktree an earlier run under this key made on the far device: the open starts in it, as
    // that run's would have, and makes none of its own, so the create keeps one worktree and one session.
    const openNew = async (kept?: ThreadWorktree): Promise<SessionOpenOutcome> => {
      const { worktree: _asked, ...request } = plan.request
      const openedBy = plan.creates ? await openerOf(options, current, callerId) : undefined
      const outcome = await plan.host.open(
        {
          ...(kept === undefined ? plan.request : { ...request, cwd: kept.path }),
          ...(openedBy === undefined ? {} : { openedBy }),
          ...(plan.creates && value.metadata !== undefined ? { metadata: value.metadata } : {}),
          refuseApprovals: true,
          ...(openName === undefined ? {} : { name: openName }),
          ...(plan.creates && loaded !== undefined ? { initialSkills: loaded } : {}),
          ...(preset === undefined ? {} : { permissionPreset: preset }),
          ...(plan.creates ? launch.profile : {}),
          ...(createdId === undefined ? {} : { durableSessionId: createdId }),
        },
        // #14397 review L1: every create, a prompt-only and an alias-only one included, is checked for reach.
        { confirmReach: plan.creates },
      )
      return kept === undefined || outcome.kind !== "ok"
        ? outcome
        : { ...outcome, thread: { ...outcome.thread, worktree: kept } }
    }
    // #15002: a create on another device left uncertain names the thread its key derives, and, when the caller gave the
    // key, that a retry under it is safe: the retry adopts a session an earlier run made, or opens one only where the
    // device proves none exists (`unopened`), so it never makes a second.
    const keyedUncertain = (result: ThreadToolResult): ThreadToolResult => {
      const device = plan.host.device
      if (result.kind !== "error" || result.error.code !== "idempotency_uncertain") return result
      if (createdId === undefined || device === undefined) return result
      const key = value.idempotency_key
      return {
        kind: "error",
        error: {
          ...result.error,
          next_action:
            key === undefined
              ? `Read thread ${createdId} on device ${device} (tool.thread_read({ thread }) in an eval cell) once tool.thread_list({ all_scope: true }) lists it, before creating it again.`
              : `Retry tool.thread_create() in an eval cell with the same idempotency_key (${key}): a thread an earlier run made under it is answered as this create's (named, its prompt sent once), and none is opened twice.`,
          details: {
            ...result.error.details,
            device,
            thread: createdId,
            ...(key === undefined ? {} : { retry_same_key_safe: true }),
          },
        },
      }
    }
    let outcome: SessionOpenOutcome
    if (earlier?.kind === "live") outcome = { kind: "ok", thread: earlier.thread }
    else if (earlier?.kind === "file") outcome = await plan.host.open(fileOpen(earlier))
    else if (retriesElsewhere) {
      const found =
        createdId === undefined
          ? undefined
          : await plan.host.adopt?.(
              {
                durableSessionId: createdId,
                ...(openName === undefined ? {} : { name: openName }),
                ...(firstWorktree === undefined ? {} : { worktree: firstWorktree }),
              },
              { confirmReach: true },
            )
      // #15002: the earlier open made nothing the device holds (it was lost on the way): open it now under the same id.
      // A worktree the earlier run made is its own: the open starts in it, so the create is never opened elsewhere.
      if (found !== undefined) outcome = found
      else if (createdId !== undefined && (await plan.host.unopened?.(createdId)) === true)
        outcome = await openNew(firstWorktree)
      else return keyedUncertain(stillUncertain())
    } else
      try {
        outcome = await openNew()
        madeNew = plan.creates
      } catch (error) {
        const found = await reopened()
        if (found === undefined) throw error
        outcome = found
      }
    if (outcome.kind === "error") return keyedUncertain(outcome)
    opened = outcome.thread
    if (earlier?.kind !== "live" && plan.host.device === undefined)
      openedHere = {
        madeNew,
        priorIncarnation,
        ...(madeNew && outcome.thread.worktree !== undefined && plan.host.discard !== undefined
          ? { worktree: outcome.thread.worktree, discard: plan.host.discard }
          : {}),
      }
    // An explicit reopen is the one way a retired thread runs again (`retired.ts`).
    const sessions = options.sessionsDirectory?.()
    if (!plan.creates && plan.reopenedId !== undefined && sessions !== undefined)
      recordReopen(sessions, plan.reopenedId, options.store.now())
    const created: ThreadToolResult = {
      ...openedResult(outcome.thread, deduplicated),
      ...(plan.creates && loaded !== undefined ? { requested_skills: loaded } : {}),
      ...workspaceNote(outcome.thread, callerCwd),
    }
    const recorded = plan.creates
      ? await recordThreadCreator(options, current, callerId, created, value.metadata)
      : plan.host.device === undefined
        ? await keepName(options, created, kept, outcome.thread, await plan.host.visible(), callerId, view)
        : created
    if (plan.localAlias !== undefined)
      return recorded.kind === "ok"
        ? ({ ...recorded, alias_scope: "local", alias_unavailable: plan.localAlias } as ThreadToolResult)
        : recorded
    // #14648 review M2: the alias is claimed only once this create stands. A local open with a first prompt can still be
    // refused (its host never registered the session); claiming after that verdict means a refusal holds no claim to
    // undo, so it can neither leak a new alias nor release one the thread held before, whatever the registry answers.
    const applyAlias = async (recorded: ThreadToolResult): Promise<ThreadToolResult> => {
      if (!plan.creates) return await withAlias(options.remote, value.alias, recorded, plan.host.device)
      const claimed = await claimCreatedAlias(options.remote, value.alias, recorded, plan.host.device)
      if (!("local" in claimed)) return claimed
      // The account was gone by the claim, after the create: the alias names the new thread here, as with no account.
      if (recorded.kind !== "ok" || !("thread" in recorded) || value.alias === undefined) return recorded
      const local = { alias_scope: "local", alias_unavailable: claimed.local } as const
      if (value.name !== undefined) return { ...recorded, ...local } as ThreadToolResult
      const localName = value.alias.trim()
      const nameRefusal = await nameCreatedThread(
        options,
        recorded.thread,
        localName,
        await plan.host.visible(),
        callerId,
        view,
      )
      return (
        nameRefusal === undefined
          ? { ...recorded, name: localName, link: threadLink(recorded.thread, localName), ...local }
          : {
              ...recorded,
              ...local,
              local_name_unavailable: nameRefusal.code,
              ...(nameRefusal.reason === undefined ? {} : { local_name_unavailable_reason: nameRefusal.reason }),
            }
      ) as ThreadToolResult
    }
    if (value.alias !== undefined && value.prompt !== undefined && plan.host.device === undefined) {
      deferredAlias = applyAlias
      return recorded
    }
    return await applyAlias(recorded)
  })()
  // A create given no prompt says so (`prompt: null`), so a caller sees nothing was sent (the owner's lost-brief case).
  if (value.prompt === undefined) return made.kind === "ok" ? ({ ...made, prompt: null } as ThreadToolResult) : made
  if (made.kind !== "ok" || opened === undefined) return made
  const thread = opened
  const here = openedHere
  const unregistered =
    here === undefined
      ? undefined
      : {
          check: async () => {
            const owner = await options.store.sessionOwner(thread.thread_id)
            return owner?.endpoint == null || owner.incarnation === here.priorIncarnation
          },
          refuse: (deliveryId: string) => refuseUnregistered(options, context, thread, deliveryId, here),
        }
  const prompt = await promptThatRan(await firstPrompt(current, opened, value, context), opened, context, unregistered)
  if ("not_started" in prompt) return { kind: "error", error: prompt.not_started }
  const stands = { ...made, prompt } as ThreadToolResult
  if (deferredAlias === undefined) return stands
  const aliased = await deferredAlias(stands)
  return aliased.kind === "error" && !("error" in prompt)
    ? aliasFailedAfterPrompt(aliased.error, thread, prompt)
    : aliased
}

/**
 * #14648 review M1: the alias of a local create is claimed after its first prompt was delivered, so an alias failure
 * there (a registry outage, a lost race) must not hide that delivery: the failure carries the prompt's delivery and its
 * receipt (`delivery_id`), and says not to send it again, so a caller recovering from it never runs the work twice.
 */
function aliasFailedAfterPrompt(
  failure: ThreadToolFailure,
  thread: HostedThread,
  prompt: Exclude<ThreadCreatePrompt, { readonly error: ThreadToolFailure }>,
): ThreadToolResult {
  const receipt = prompt.delivery_id === undefined ? "" : ` (delivery ${prompt.delivery_id})`
  return {
    kind: "error",
    error: {
      ...failure,
      message: `${failure.message} Thread ${thread.thread_id} exists and its first prompt was already delivered${receipt}: ${prompt.delivery.kind}.`,
      next_action: `Do not send the first prompt again. Once the cause above is fixed, set the alias in an eval cell with thread_rename: tool.thread_rename({ thread: "${thread.thread_id}", alias, all_scope: true }). ${failure.next_action}`,
      details: { ...failure.details, thread: thread.thread_id, prompt },
    },
  }
}

/**
 * A created thread runs its first prompt, or the create fails (the held-thread report: an ok create whose prompt sat
 * queued for hours with nobody told). A prompt the send answered started or steered stands. So does one the thread
 * admitted to its queue (behind a turn, a question or a hold), answered with what it waits on: it runs after that, and a
 * resend would deliver it twice (#14363 review M1). So does one stored for a session that is woken with it, here or on
 * another device: it runs when the wake does, the same state a thread_send to it answers, with a next_action not to
 * send it again (#14363 delta review L1). On another device the engine answers queued only once it took the prompt; on
 * this device a prompt not yet admitted is waited for, bounded by the call's budget, until its row is admitted. A
 * prompt no device stored or admitted answers `prompt_not_started`, which names the thread, the delivery and its last state: the thread exists, so the recovery is
 * a read and a send to it, never another create. A delivery that failed outright stays the prompt's own error on the
 * ok create, as before.
 */
async function promptThatRan(
  prompt: ThreadCreatePrompt,
  thread: HostedThread,
  context: CreateContext,
  unregistered?: UnregisteredCheck,
): Promise<ThreadCreatePrompt | { readonly not_started: ThreadToolFailure }> {
  if ("error" in prompt) return prompt
  const { delivery } = prompt
  if (delivery.kind === "started" || delivery.kind === "steered") return prompt
  const local = thread.device === undefined
  // #14648: a session this create opened here is live in the host that opened it, so a wake adds nothing while that host
  // has not registered it with the gateway: the prompt is waited for as any other not yet admitted, never stored as runnable.
  if (
    delivery.kind === "queued" &&
    delivery.waiting_on?.kind === "wake" &&
    !(local && unregistered !== undefined && (await unregistered.check()))
  )
    return {
      ...prompt,
      next_action: `The prompt is stored${local ? "" : ` on device ${thread.device}`} and runs when ${thread.thread_id} wakes: do not send it again. Check it with thread_read (tool.thread_read({ thread }) in an eval cell).`,
    }
  if (!local && delivery.kind === "queued") return behindCap(prompt, thread)
  const admittedAs = (waited: PromptStart | undefined): ThreadCreatePrompt | undefined => {
    if (waited?.kind === "started") return { ...prompt, delivery: waited.delivery }
    if (waited?.kind !== "queued") return undefined
    const position = delivery.kind === "queued" ? delivery.queue_position : 1
    const waiting = waited.waiting_on === undefined ? {} : { waiting_on: waited.waiting_on }
    return behindCap({ ...prompt, delivery: { kind: "queued", queue_position: position, ...waiting } }, thread)
  }
  let waited =
    local && prompt.delivery_id !== undefined ? await context.awaitPromptStart(prompt.delivery_id) : undefined
  const admitted = admittedAs(waited)
  if (admitted !== undefined) return admitted
  if (
    unregistered !== undefined &&
    prompt.delivery_id !== undefined &&
    waited?.kind === "not_started" &&
    waited.state === "queued" &&
    (await unregistered.check())
  ) {
    const refused = await unregistered.refuse(prompt.delivery_id)
    if (refused !== undefined) return { not_started: refused }
    // A drain claimed the row as it was withdrawn: the session took the prompt after all.
    waited = await context.awaitPromptStart(prompt.delivery_id)
    const late = admittedAs(waited)
    if (late !== undefined) return late
  }
  const state = waited?.kind === "not_started" ? waited.state : delivery.kind
  const waitingOn = delivery.kind === "queued" ? delivery.waiting_on : undefined
  const where = local ? "" : ` on device ${thread.device}`
  return {
    not_started: threadToolFailure(
      "prompt_not_started",
      `Thread ${thread.thread_id} was created${where}, but its first prompt did not start a turn (its delivery is ${state}${waitingOn === undefined ? "" : `, waiting on its ${waitingOn.kind}`}).`,
      `The thread exists: read it with thread_read (tool.thread_read({ thread }) in an eval cell) to see whether the prompt ran, then send the prompt again with thread_send to ${thread.thread_id} (tool.thread_send({ thread, message }) in an eval cell) if it did not. Do not create the thread again.`,
      {
        thread: thread.thread_id,
        ...(thread.device === undefined ? {} : { device: thread.device }),
        ...(prompt.delivery_id === undefined ? {} : { delivery_id: prompt.delivery_id }),
        state,
        ...(waitingOn === undefined ? {} : { waiting_on: waitingOn }),
      },
    ),
  }
}

/** #14648: what this create opened on this device, and so answers for when it rolls back. */
type OpenedHere = {
  /** The session file is this open's own (a new thread, not a reopened file). */
  readonly madeNew: boolean
  /** The incarnation the session's registration had before this open, so an earlier life's is not taken for this one. */
  readonly priorIncarnation: string | null
  /** The worktree and branch this open made, and how its host removes them. */
  readonly worktree?: ThreadWorktree
  readonly discard?: SessionHost["discard"]
}

/** #14648: whether the session a create opened here is still unregistered, and the refusal that ends it if so. */
type UnregisteredCheck = {
  readonly check: () => Promise<boolean>
  /** Withdraws the prompt and ends the session; `undefined` when a drain took the prompt first. */
  readonly refuse: (deliveryId: string) => Promise<ThreadToolFailure | undefined>
}

/**
 * #14648: a session this create opened on this device whose host never registered it with the gateway (a thread host
 * that runs another omo, whose gateway refuses this machine's store) can never take its prompt: every send and wake waits
 * forever. The create takes the prompt back out of the gateway, ends the session on its host, removes the session file
 * of a thread it made new, and refuses `host_unavailable`. `created` says whether a thread is still there (an end or a
 * removal failed), with what failed.
 */
async function refuseUnregistered(
  options: ThreadToolSurfaceOptions,
  context: CreateContext,
  thread: HostedThread,
  deliveryId: string,
  here: OpenedHere,
): Promise<ThreadToolFailure | undefined> {
  const { madeNew } = here
  // Only this create's own prompt is taken back: other messages a reopened thread holds stay queued for it.
  const store = options.store
  if (!(await store.refuseQueued({ now: store.now(), delivery_id: deliveryId, reason: "target_closed" })))
    return undefined
  const failures: string[] = []
  const located = await locateControl(options, await context.view(), thread.thread_id, true, context.callerId)
  let ended = located.kind === "not_live"
  if (located.kind === "error")
    failures.push(`locating it failed: ${located.result.kind === "error" ? located.result.error.code : "unknown"}`)
  if (located.kind === "control") {
    try {
      // A rollback, not a close on request: other messages a reopened thread holds stay queued for its next wake.
      const closed = await closeThread(located.control, { force: true, record: false })
      ended = closed.kind === "ok"
      if (closed.kind === "error") failures.push(`ending it failed: ${closed.error.code}`)
    } catch (error) {
      failures.push(`ending it failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let left = !ended
  if (ended && madeNew)
    for (const path of sessionFilesOf(options, thread.thread_id))
      try {
        await rm(path, { force: true })
      } catch (error) {
        left = true
        failures.push(`removing its session file failed: ${error instanceof Error ? error.message : String(error)}`)
      }
  // The worktree and branch this open made go with the session (#14648 review): a refused create leaves neither behind.
  let worktreeRemoved = false
  if (ended && here.worktree !== undefined && here.discard !== undefined) {
    const kept = await here.discard(here.worktree).catch((error: unknown) => ({
      kind: "error" as const,
      error: { message: error instanceof Error ? error.message : String(error) },
    }))
    worktreeRemoved = kept === undefined
    if (kept !== undefined) {
      left = true
      failures.push(
        `removing its worktree ${here.worktree.path} (branch ${here.worktree.branch}) failed: ${kept.error.message}`,
      )
    }
  }
  const engine = thread.engine_version === undefined ? "" : ` (it runs engine ${thread.engine_version})`
  return threadToolFailure(
    "host_unavailable",
    left || failures.length > 0
      ? `Thread ${thread.thread_id} was opened on this device, but the thread host running it${engine} never registered it with this omo's gateway, so its first prompt could not start; the prompt was taken back, but ${failures.join("; ")}.`
      : `The thread host on this device${engine} never registered the session this create opened with this omo's gateway, so its first prompt could not start. The prompt was taken back and the session ended${madeNew ? "; nothing was left behind" : ""}.`,
    "That host most likely runs a different omo release than this session. Hand it over to this omo with `omo host handoff` (or quit and reopen the OmO Desktop app that runs it), then create the thread again.",
    {
      reason: "control_endpoint_unregistered",
      created: madeNew && left,
      thread: thread.thread_id,
      delivery_id: deliveryId,
      dropped_deliveries: [deliveryId],
      ...(here.worktree === undefined
        ? {}
        : { worktree: { path: here.worktree.path, branch: here.worktree.branch, removed: worktreeRemoved } }),
      ...(thread.engine_version === undefined ? {} : { engine_version: thread.engine_version }),
      ...(failures.length === 0 ? {} : { failures }),
    },
  )
}

/**
 * #14673: the session files `durableId` has on this device, found by the id in senpi's file name and header. A host may
 * still list a session it just ended (its unload lags the close's answer), so the listing cannot say whether a file is
 * left. Only a regular file whose real folder is a project folder of the real sessions directory counts: a symlink is
 * never followed out, so the removal reaches no other session's file and nothing outside that directory.
 */
function sessionFilesOf(options: ThreadToolSurfaceOptions, durableId: string): string[] {
  const sessions = options.sessionsDirectory?.()
  if (sessions === undefined) return []
  let root: string
  try {
    root = realpathSync(sessions)
  } catch {
    // No sessions directory yet: the engine wrote no session file there.
    return []
  }
  return findDiskSessions(sessions, durableId, { id_only: true }).flatMap((session) => {
    const path = session.session_path
    if (session.durable_id !== durableId || !basename(path).endsWith(`_${durableId}.jsonl`)) return []
    try {
      return lstatSync(path).isFile() && dirname(realpathSync(dirname(path))) === root ? [path] : []
    } catch {
      // Gone since the listing read it.
      return []
    }
  })
}

/**
 * A first prompt the engine-turn cap holds (senpi#7138) runs only when a person sends a message or resumes the thread,
 * and a resend would deliver it twice: the answer says so.
 */
function behindCap(prompt: ThreadCreatePrompt, thread: HostedThread): ThreadCreatePrompt {
  if ("error" in prompt || prompt.delivery.kind !== "queued") return prompt
  const wait = prompt.delivery.waiting_on
  if (wait?.kind !== "engine_turn_cap") return prompt
  return {
    ...prompt,
    next_action: `The prompt is recorded but ${thread.thread_id} paused its automatic turns (${wait.reason} at ${wait.count}): it runs when a person sends it a message or resumes it. Do not send it again; check it with thread_read (tool.thread_read({ thread }) in an eval cell).`,
  }
}

/**
 * Delivers a create's `prompt` to the thread it just made, through the surface's one send path (#13410), under a key
 * derived from the create's own: a replayed create answers its stored result, so the prompt is sent once per key. The
 * target is the created thread itself (its device and durable id), never a lookup by name, so a listing that has not
 * caught up yet cannot answer not_found (#13001).
 */
async function firstPrompt(
  current: ThreadHostView,
  thread: HostedThread,
  value: ThreadCreateInput,
  context: CreateContext,
): Promise<ThreadCreatePrompt> {
  const target: DeliveryTarget =
    thread.device === undefined
      ? { kind: "local", thread_id: thread.thread_id, all_scope: true }
      : { kind: "remote", row: createdDeviceRow(thread.device, thread) }
  const send = {
    thread: thread.thread_id,
    message: value.prompt ?? "",
    ...context.first,
    ...(value.delivery === undefined ? {} : { delivery: value.delivery }),
  }
  // The thread exists from here on: a delivery that throws (a store or connection failure, not a typed refusal) is the
  // prompt's outcome, never the create's, so the caller still gets the thread it made (review L1 at 0571de8).
  let sent: ThreadToolResult
  try {
    sent = await context.deliverPrompt(current, target, send, `${context.operationId}:prompt`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // A store schema this binary does not know refuses typed here too (#13927). The generic refusal says
    // "nothing was sent or changed" and "restart this session"; neither holds for a create whose thread
    // exists, so this keeps the code and details but says what actually happened and what to do.
    const refusal = gatewaySchemaRefusal(error)
    return {
      error:
        refusal === undefined
          ? threadToolFailure(
              "internal_error",
              `The thread was created, but its first prompt was not delivered: ${message}.`,
              `Send it with thread_send to ${thread.thread_id} (tool.thread_send({ thread, message }) in an eval cell); read the thread first if the prompt may have arrived.`,
              { thread: thread.thread_id },
            )
          : threadToolFailure(
              refusal.code,
              `The thread was created, but its first prompt was not delivered: this omo build reads gateway schema ${
                (error as { readonly details?: { readonly supported?: unknown } }).details?.supported
              }, while this machine's gateway store is at schema ${
                (error as { readonly details?: { readonly found?: unknown } }).details?.found
              }: a newer omo build already upgraded it.`,
              `Update omo with \`omo update\`, then send the prompt with thread_send to ${thread.thread_id} (tool.thread_send({ thread, message }) in an eval cell).`,
              { ...refusal.details, thread: thread.thread_id },
            ),
    }
  }
  if (sent.kind === "error") return { error: sent.error }
  const { delivery, deduplicated, delivery_id, effective_mode, not_carried } = sent as Extract<
    ThreadSendResult,
    { kind: "ok" }
  >
  return {
    delivery,
    deduplicated,
    ...(not_carried === undefined ? {} : { not_carried }),
    ...(delivery_id === undefined ? {} : { delivery_id }),
    ...(effective_mode === undefined ? {} : { effective_mode }),
  }
}

/**
 * #14274: a reopened thread keeps its name. The engine resumes a session file without the name its listing showed (the
 * listing then falls back to the folder's name), so the name given at reopen, else the one the thread had, is set again
 * through thread_rename's path. A name that cannot be set is a warning on the reopened thread, never an error: it runs.
 */
async function keepName(
  options: ThreadToolSurfaceOptions,
  created: ThreadToolResult,
  wanted: string | undefined,
  thread: HostedThread,
  visible: readonly ThreadSummary[],
  callerId: string,
  view: () => Promise<ThreadHostView>,
): Promise<ThreadToolResult> {
  const name = wanted?.trim()
  // Set even when the reply already shows it: the reply can echo the listing's name while the engine holds none.
  if (name === undefined || name === "" || created.kind !== "ok") return created
  const refusal = await nameCreatedThread(options, thread.thread_id, name, visible, callerId, view)
  if (refusal === undefined) return { ...created, name, link: threadLink(thread.thread_id, name) } as ThreadToolResult
  const warning = threadToolFailure(
    refusal.code,
    "The thread was reopened, but its name was not set on it.",
    "Name it with thread_rename (tool.thread_rename({ thread, name }) in an eval cell).",
    { reason: "name_not_applied", name, ...(refusal.reason === undefined ? {} : { cause: refusal.reason }) },
  )
  const earlier = "warnings" in created && Array.isArray(created.warnings) ? created.warnings : []
  return { ...created, warnings: [...earlier, warning] } as ThreadToolResult
}

/**
 * Names a thread the create already made, through the same path thread_rename takes (the create's name check against the
 * device's threads, then the located control's setName). Answers the refusing code instead of failing, because the
 * thread exists either way: a rename that fails with no typed refusal answers `host_unavailable` with the error's message
 * as `reason`, so the result still names the created thread (withAlias's rule for every failure after the create) and a
 * failure in the rename path stays traceable.
 */
async function nameCreatedThread(
  options: ThreadToolSurfaceOptions,
  threadId: string,
  name: string,
  visible: readonly ThreadSummary[],
  callerId: string,
  view: () => Promise<ThreadHostView>,
): Promise<{ readonly code: ThreadErrorCode; readonly reason?: string } | undefined> {
  const conflict = checkNameConflict(
    visible.filter((thread) => thread.thread_id !== threadId),
    name,
  )
  if (conflict.kind === "error") return { code: conflict.code }
  const located = await locateControl(options, await view(), threadId, true, callerId)
  if (located.kind === "not_live") return { code: "not_resumable" }
  if (located.kind === "error")
    return { code: located.result.kind === "error" ? located.result.error.code : "host_unavailable" }
  try {
    await located.control.setName(name)
  } catch (error) {
    const refusal = controlRefusalOf(error)
    if (refusal !== undefined) return { code: refusal.code }
    const message = [...(error instanceof Error ? error.message : String(error))]
    // A failed RPC can carry a whole host reply frame (live-surface.ts), and the result is kept in the call's receipt.
    const reason =
      message.length > RENAME_REASON_MAX_CHARS
        ? `${message.slice(0, RENAME_REASON_MAX_CHARS).join("")}…`
        : message.join("")
    return { code: "host_unavailable", reason }
  }
  return undefined
}

/**
 * An existing thread this device is asked to open: live in the view, a session file the address book names, or neither.
 * Resolved among this device's book only (no account): placement already chose this device.
 */
async function existingHere(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  address: string,
  callerId: string,
): Promise<LocalExisting> {
  const localFor = sendBookFor(options, current)
  const resolved = await resolve(
    { remote: undefined, workspace: options.callerWorkspaceRoot(), book: localFor },
    address,
    {
      operation: "open_existing",
      principal: principalOf(callerId),
      scope: { all_scope: true },
    },
  )
  if (resolved.kind === "error") return { kind: "error", result: { kind: "error", error: resolved } }
  const live = targetSession(current, resolved.id)
  if (live !== undefined) return { kind: "live", thread: summary(live) }
  // The book as the resolved thread names it, so a session file found by its thread part carries its path.
  const entry = sendAddressBook(options, current, resolved.id, true).find(
    (candidate) => candidate.thread_id === resolved.id,
  )
  if (entry?.session_path === undefined || entry.session_path === null)
    return {
      kind: "error",
      result: failure(
        "not_resumable",
        "The thread has no session file on this device to open.",
        "Call thread_list (tool.thread_list() in an eval cell) and pick a thread it lists.",
      ),
    }
  const name = entry.name?.trim()
  const sessions = options.sessionsDirectory?.()
  return {
    kind: "file",
    thread: resolved.thread,
    ...(sessions !== undefined && retirementOf(sessions, resolved.thread) !== undefined
      ? { retired: true as const }
      : {}),
    sessionPath: entry.session_path,
    ...(name === undefined || name === "" ? {} : { name }),
    ...(isAbsolute(entry.cwd) ? { cwd: entry.cwd } : {}),
  }
}

/**
 * The open of a session file here: it names the folder the file records, so the engine resumes it there without probing
 * the file's path on its loop, a probe that fails open_failed on a loaded host (#14296).
 */
const fileOpen = (file: Extract<LocalExisting, { readonly kind: "file" }>) => ({
  sessionPath: file.sessionPath,
  refuseApprovals: true,
  ...(file.cwd === undefined ? {} : { cwd: file.cwd }),
  ...(file.retired === true ? { reopenRetired: true as const } : {}),
})

/** The worktree an uncertain create's first answer kept (its receipt note, `uncertainNote`), when it names a whole one. */
function keptWorktree(note: string | null | undefined): ThreadWorktree | undefined {
  const kept = note === null || note === undefined ? undefined : noteCause(note).details?.["worktree"]
  if (typeof kept !== "object" || kept === null) return undefined
  const { path, branch, base, repository } = kept as Record<string, unknown>
  return typeof path === "string" &&
    typeof branch === "string" &&
    typeof base === "string" &&
    typeof repository === "string"
    ? (kept as ThreadWorktree)
    : undefined
}

/** `metadata` only for a new thread, at most 4 KB as JSON: refused before anything opens (#15221 row 25). */
function metadataRefusal(value: ThreadCreateInput): ThreadToolResult | undefined {
  if (value.metadata === undefined) return undefined
  if (value.thread !== undefined)
    return failure(
      "invalid_arguments",
      "metadata applies only to a new thread; nothing was opened.",
      "Drop metadata to open an existing thread, or leave thread unset to create one.",
      { field: "metadata" },
    )
  const json = JSON.stringify(value.metadata)
  const bytes = json === undefined ? 0 : Buffer.byteLength(json, "utf8")
  if (json !== undefined && bytes <= THREAD_METADATA_MAX_BYTES) return undefined
  return json === undefined
    ? failure("invalid_arguments", "metadata must be a JSON value.", "Pass a JSON value as metadata.", {
        field: "metadata",
      })
    : failure(
        "metadata_too_large",
        `metadata is ${bytes} bytes as JSON; the limit is ${THREAD_METADATA_MAX_BYTES}. Nothing was created.`,
        "Store a smaller value and keep the rest in a file the thread can read.",
        { field: "metadata", bytes, limit: THREAD_METADATA_MAX_BYTES },
      )
}

/** The session making a create and its device, carried on the open so the hosting device records the opener (#15221 row 25). */
async function openerOf(
  options: ThreadToolSurfaceOptions,
  view: ThreadHostView,
  callerId: string,
): Promise<{ readonly thread: string; readonly device: string } | undefined> {
  const thread = resolveCallerDurableId(options, view, callerId)
  if (thread === undefined) return undefined
  const here = await thisDeviceId(options.remote)
  return "device" in here ? { thread, device: here.device } : undefined
}
