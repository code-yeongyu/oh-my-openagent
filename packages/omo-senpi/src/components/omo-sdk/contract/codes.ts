// The code registry of design 4.4: every failure code a P1a row returns in its refusal scenarios and the form of its next_action (the SDK operation to call next, never a CLI verb). A code of the three
// source lists that no P1a row returns is in HELD_CODES with the reason; the check fails on a code in neither.
/** `retires_with`: the slice after which no root call returns the code any more; its scenario flips there. */
type CodeEntry = {
  readonly next_action: string
  readonly retires_with?: string
}

export const OMO_CODE_REGISTRY = {
  accounts_unreachable: {
    next_action:
      "The sign-in page did not answer; check the network or the accounts origin, then call account.signIn again.",
  },
  already_signed_in: {
    next_action: "This device is signed in; call account.whoami, or account.signOut before signing in again.",
  },
  device_limit: {
    next_action:
      "The account is at its device limit; revoke one listed in details (devices.revoke), then sign in again.",
  },
  machine_exists: {
    next_action: "This machine already has a device on the account; sign in with replace to take it over.",
  },
  account_mismatch: {
    next_action: "This memory waits for the account in details.account; sign in to that account to choose for it.",
  },
  alias_taken: {
    next_action: "Choose another alias, or clear it from its holder (details.holder) first.",
  },
  ambiguous_target: {
    next_action: "Pick one candidate from details.candidates and call it again with its exact address.",
  },
  approval_denied: {
    next_action: "The person declined; nothing changed.",
  },
  approval_expired: {
    next_action: "Start again; the approval window passed.",
  },
  backup_mismatch: {
    next_action: "restore the file by hand from your own copy",
  },
  backup_missing: {
    next_action: "restore the file by hand from your own copy",
  },
  caller_context_missing: {
    next_action: "Name the thread: self is an address only a session can use.",
  },
  cancelled: {
    next_action: "Call it again if it is still wanted.",
  },
  chain_count_limit: {
    next_action: "End the chain; it is longer than the delivery chain limit.",
  },
  changed_since_edit: {
    next_action: "read the file's current state; edit it again instead of reverting",
  },
  conflict: {
    next_action:
      "The device's or the account's state does not allow this; details.reason says which, and the message what to do.",
  },
  count_changed: {
    next_action: "Call sync.ownership.list again and show the person the new count in details.files before choosing.",
  },
  credential_store_locked: {
    next_action: "Unlock the credential store, then retry.",
  },
  credential_store_unavailable: {
    next_action: "Call account.store.status to see where credentials live, then retry.",
  },
  cursor_invalid: {
    next_action: "Read again without a cursor, or with the next_cursor a read answered.",
  },
  cursor_stale: {
    next_action: "Read again without a cursor; the transcript moved past it.",
  },
  delivered_unconfirmed: {
    next_action: "It may have run or may still run; call threads.read with delivery_id before sending again.",
  },
  desktop_sign_in: {
    next_action: "This machine is signed in through the desktop app; act there.",
  },
  device_revoked_here: {
    next_action:
      "The target holds a sign-in to a device this account revoked (details.deviceId); sign the target out, then call devices.enroll again.",
  },
  device_service_off: {
    next_action:
      "The target signed in but its device service is not on; turn it on there, then call devices.enroll again.",
  },
  device_offline: {
    next_action: "Call devices.list; retry once the device is online.",
  },
  device_service_unavailable: {
    next_action: "Call deviceService.status, then retry.",
  },
  foreign_live_owner: {
    next_action: "Call threads.locate; the thread is live under another owner, so act through that owner.",
  },
  gateway_schema_too_new: {
    next_action: "Update omo (install.update), restart this session, then retry.",
  },
  host_error: {
    next_action: "It may have run; read the session's current state before resending.",
  },
  host_not_answering: {
    next_action: "Call devices.list to see whether the device is online, then retry.",
  },
  host_unavailable: {
    next_action: "Call deviceService.status or daemon.status to see why, then retry.",
  },
  idempotency_conflict: {
    next_action: "Retry with a new idempotency_key, or repeat the original arguments.",
  },
  idempotency_in_progress: {
    next_action: "Wait, then repeat the call with the same idempotency_key for its stored result.",
  },
  idempotency_uncertain: {
    next_action: "Read the target's current state before repeating; it may have run.",
  },
  install_failed: {
    next_action: "Fix what details.reason names, or install omo on the target, then call it again.",
  },
  internal_error: {
    next_action: "Retry; if it fails again, report it with the details.",
  },
  invalid_arguments: {
    next_action: "Fix the named input and call it again.",
  },
  invalid_config: {
    next_action: "run the configuration check to read the file's problems, fix them by hand, then edit again",
  },
  invalid_value: {
    next_action: "pass a model id, a list of model ids, a reasoning token, or a value of the engine setting's type",
  },
  loop_detected: {
    next_action: "Stop the exchange; the same delivery is circling between threads.",
  },
  message_too_large: {
    next_action: "Send less in one call.",
  },
  metadata_too_large: {
    next_action:
      "Store a value of at most 4096 bytes as JSON (details.limit) and keep the rest in a file the thread can read; nothing was created or changed.",
  },
  model_ambiguous: {
    next_action: "Pick one model from details.candidates, or pass provider.",
  },
  model_not_found: {
    next_action: "Pick a model from details.available and call it again.",
  },
  name_conflict: {
    next_action: "Choose another name, or address the thread that holds it.",
  },
  no_transport: {
    next_action: "Call deviceService.status to see why this device has no relay transport, then retry.",
  },
  not_creator: {
    next_action:
      "Only the thread's opener (its created_by in threads.list) can do this; act without mine, or from the thread that opened it.",
  },
  not_editable_here: {
    next_action:
      "edit omo_user, omo_project, engine_global or engine_project; under a desktop launch, change the engine's settings in the desktop app",
  },
  not_found: {
    next_action:
      "Call threads.list or devices.list for the current ids, then call it again; for the account, sign this device in again.",
  },
  not_online_before_deadline: {
    next_action:
      "The new device did not come online in time; check its device service (details.sessionBound), then call devices.enroll again.",
  },
  not_resumable: {
    next_action: "Call threads.get for the thread's state; open it again with threads.create before controlling it.",
  },
  target_retired: {
    next_action:
      "Send to the session that holds its role now (details.successor); reopen it with threads.create({ thread }) only if it must run again.",
  },
  not_steerable: {
    next_action: "Send with delivery auto or follow_up instead of steer.",
  },
  overloaded: {
    next_action: "Retry after a short wait.",
  },
  pair_loop_guard: {
    next_action: "This is a send loop; send to this target again after details.retry_after_ms.",
  },
  partial_commit: {
    next_action: "Read details.partial for what was done, then call it again for the rest.",
  },
  path_not_allowed: {
    next_action: "use a model-routing key or a typed engine setting",
  },
  policy_blocked: {
    next_action: "ask the user; pass the confirmed rules in acknowledge, or change the edit",
  },
  queue_full: {
    next_action: "Wait for the target to read its queue (threads.wait), then send again.",
  },
  receipt_mismatch: {
    next_action: "pass the receipt config.edit answered, unchanged",
  },
  receipt_not_found: {
    next_action: "pass the receipt config.edit answered, unchanged",
  },
  relay_requires_paid_plan: {
    next_action: "The account's plan has no relay; upgrade it, then call deviceService.status.",
  },
  scope_denied: {
    next_action: "Call it again with all_scope, or with an input this caller may pass.",
  },
  sender_not_allowed: {
    next_action: "This caller may not send there; send as the principal that may.",
  },
  service_refused: {
    next_action: "Read details for the account service's reason.",
  },
  service_unreachable: {
    next_action: "Check the network, then retry.",
  },
  session_ended: {
    next_action: "The session ended; open it again with threads.create.",
  },
  session_not_found: {
    next_action: "pass { session } as a session file path or id, or run inside a session",
  },
  signed_in_elsewhere: {
    next_action: "The target is signed in to another account; sign it out there, then call devices.enroll again.",
  },
  signed_out: {
    next_action: "Sign in (omo login), then retry.",
  },
  symlink_refused: {
    next_action: "replace the symlink with the real file, or edit the file it points to by hand",
  },
  target_auth_failed: {
    next_action:
      "The target refused this caller's credentials; give it a key or login it accepts, then call devices.enroll again.",
  },
  target_host_unverified: {
    next_action:
      "The target's host key is unknown or changed; check it out of band and trust it, then call devices.enroll again.",
  },
  target_unreachable: {
    next_action: "The target could not be reached; check the machine and its network, then call devices.enroll again.",
  },
  thinking_level_unsupported: {
    next_action: "Pick a level from details.supported.",
  },
  timeout: {
    next_action: "Retry the call; if it changes something, read the current state first.",
  },
  transport_expired: {
    next_action: "It may have run; read the session's current state before resending.",
  },
  turn_active: {
    next_action: "Wait for the turn with threads.wait, or pass the input that interrupts it, then retry.",
  },
  turn_conflict: {
    next_action: "Call threads.get for the active turn, then retry with that expected_turn_id.",
  },
  unchanged: {
    next_action: "nothing to do; no backup or record was written",
  },
  unconfirmed: {
    next_action: "It may have run; read the session's current state before resending.",
  },
  undelivered: {
    next_action: "Nothing ran; resend with a new idempotency_key.",
  },
  unsupported_platform: {
    next_action:
      "The device service does not run on the target's platform (details.os, details.arch); enroll a supported machine.",
  },
  unsupported: {
    next_action: "Update omo and the device service, or use the alternative details.reason names.",
  },
  access_not_open: {
    next_action: "The account's access to OmO is not open yet; call devices.enroll again once it is.",
  },
  clock_skew: {
    next_action: "A clock is off from the service's (details name which); set it, then call devices.enroll again.",
  },
  email_unverified: {
    next_action: "Verify the account's email address, then call devices.enroll again with via invite.",
  },
  invite_refused: {
    next_action: "The service refused the device invite; call devices.enroll again for a new one.",
  },
  issuer_mismatch: {
    next_action:
      "The target's OmO service is not the one this account's invite was minted for; point the target at this account's service, then call devices.enroll again.",
  },
  invites_off: {
    next_action: "Device invites are turned off for this account; turn them on, or call devices.enroll with via code.",
  },
  invites_unavailable: {
    next_action: "The account service takes no device invites; call devices.enroll with via code.",
  },
  key_known: {
    next_action: "The account already knows the target's new key; call devices.enroll again.",
  },
  not_a_machine_device: {
    next_action: "Only a signed-in CLI or desktop device invites a machine; call devices.enroll from one.",
  },
  rate_limited: {
    next_action: "This device minted too many invites; wait details.retryAfterSeconds, then call devices.enroll again.",
  },
  target_device_service_install_failed: {
    next_action:
      "The target signed in but its device service did not install or is held closed (details.state); run omo remote enable on the target to see why, fix it, then call devices.enroll again.",
  },
  target_omo_outdated: {
    next_action: "The target's omo takes no device invite; update omo there, or call devices.enroll with via code.",
  },
  grant_unknown: {
    next_action:
      "The account has no such enrollment grant; the person mints one on the account page, then call devices.enroll with it.",
  },
  grant_revoked: {
    next_action: "The person revoked this enrollment grant; they mint a new one, then call devices.enroll with it.",
  },
  grant_expired: {
    next_action: "This enrollment grant expired; the person mints a new one, then call devices.enroll with it.",
  },
  grant_exhausted: {
    next_action:
      "This enrollment grant enrolled all its devices (details.used of details.limit); the person mints a new one, then call devices.enroll with it.",
  },
  grant_name_prefix: {
    next_action:
      "Call devices.enroll again with a deviceName that starts with details.namePrefix, or with none (the prefix is then applied).",
  },
  grant_provider: {
    next_action:
      "This enrollment grant is for another box provider; call devices.enroll with the provider it names, or the person mints one for this provider.",
  },
} as const satisfies Readonly<Record<string, CodeEntry>>

/**
 * Design 4.4: reserved for a call whose slice has not landed. It is outside the registry on purpose: no row may return
 * it as an outcome (a scenario that expects it fails, script/sdk-parity/conformance.ts), so no refusal scenario names it.
 */
const RESERVED_CODES = ["not_implemented"] as const

export type OmoCode = keyof typeof OMO_CODE_REGISTRY | (typeof RESERVED_CODES)[number]

export type HeldCode =
  | { readonly because: "held-rows"; readonly rows: readonly string[] }
  | { readonly because: "no-producer"; readonly note: string }
  | { readonly because: "inside-ok-answer"; readonly row: string; readonly note: string }
  | { readonly because: "principal-only"; readonly note: string }

// A source code no P1a call returns as its failure, with the checked reason: only rows P1a holds return it, no core
// produces it today (a grep of thread/, remote/ and omo-sdk/ finds no producer), it is part of an ok answer, or only a
// principal P1a-s wires can meet it.
export const HELD_CODES: Readonly<Record<string, HeldCode>> = {
  local_only: { because: "held-rows", rows: ["remote.sessions.open", "remote.sessions.send"] },
  approval_route_locked: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); answering a dialog is attach's, held for P1a-s",
  },
  approval_unavailable: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); answering a dialog is attach's, held for P1a-s",
  },
  orphaned: { because: "no-producer", note: "no producer in the source today (declared in THREAD_ERROR_CODES only)" },
  no_active_turn: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); an idle interrupt answers ok with interrupted false",
  },
  transport_closed: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); a closed socket maps to host_unavailable",
  },
  prompt_not_started: {
    because: "inside-ok-answer",
    row: "threads.create",
    note: "carried inside an ok answer: the thread is created and the first prompt's failure is its prompt.error",
  },
  reply_target_mismatch: {
    because: "principal-only",
    note: "the reply policy refuses a session answering a delivery (T1a); a script holds no reply allowance",
  },
}
