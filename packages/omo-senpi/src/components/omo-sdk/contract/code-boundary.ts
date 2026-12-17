import type { CodeEntry } from "./code-entry"

export const BOUNDARY_CODES = {
  ambiguous_target: {
    next_action: "Pick one candidate from details.candidates and call it again with its exact address.",
  },
  backup_mismatch: {
    next_action: "restore the file by hand from your own copy",
  },
  backup_missing: {
    next_action: "restore the file by hand from your own copy",
  },
  cancelled: {
    next_action: "Call it again if it is still wanted.",
  },
  changed_since_edit: {
    next_action: "read the file's current state; edit it again instead of reverting",
  },
  device_service_unavailable: {
    next_action: "Call deviceService.status, then retry.",
  },
  foreign_live_owner: {
    next_action: "Call threads.locate; the thread is live under another owner, so act through that owner.",
  },
  device_unavailable: {
    next_action: "Call deviceService.status or daemon.status to see why, then retry.",
  },
  idempotency_conflict: {
    next_action: "Retry with a new idempotency_key, or repeat the original arguments.",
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
  not_editable_here: {
    next_action:
      "edit omo_user, omo_project, engine_global or engine_project; under a desktop launch, change the engine's settings in the desktop app",
  },
  not_found: {
    next_action:
      "Call threads.list or devices.list for the current ids, then call it again; for the account, sign this device in again.",
  },
  path_not_allowed: {
    next_action: "use a model-routing key or a typed engine setting",
  },
  policy_blocked: {
    next_action: "ask the user; pass the confirmed rules in acknowledge, or change the edit",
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
  service_unreachable: {
    next_action: "Check the network, then retry.",
  },
  session_not_found: {
    next_action: "pass { session } as a session file path or id, or run inside a session",
  },
  signed_out: {
    next_action: "Sign in (omo login), then retry.",
  },
  symlink_refused: {
    next_action: "replace the symlink with the real file, or edit the file it points to by hand",
  },
  timeout: {
    next_action: "Retry the call; if it changes something, read the current state first.",
  },
  unchanged: {
    next_action: "nothing to do; no backup or record was written",
  },
  unsupported: {
    next_action: "Update omo and the device service, or use the alternative details.reason names.",
  },
} as const satisfies Readonly<Record<string, CodeEntry>>
