import type { CodeEntry } from "./code-entry"

export const ACCOUNT_DEVICE_CODES = {
  accounts_unreachable: {
    next_action:
      "The sign-in page did not answer; check the network or the accounts origin, then call account.signIn again.",
  },
  already_signed_in: {
    next_action: "This device is signed in; call account.whoami, or account.signOut before signing in again.",
  },
  held_by_device_service: {
    next_action:
      "This computer's device service holds the device; sign in from the OmO desktop app to share it, never forget it here.",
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
  approval_denied: {
    next_action: "The person declined; nothing changed.",
  },
  approval_expired: {
    next_action: "Start again; the approval window passed.",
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
  install_failed: {
    next_action: "Fix what details.reason names, or install omo on the target, then call it again.",
  },
  not_online_before_deadline: {
    next_action:
      "The new device did not come online in time; check its device service (details.sessionBound), then call devices.enroll again.",
  },
  service_refused: {
    next_action: "Read details for the account service's reason.",
  },
  session_ended: {
    next_action: "The session ended; open it again with threads.create.",
  },
  signed_in_elsewhere: {
    next_action: "The target is signed in to another account; sign it out there, then call devices.enroll again.",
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
  unsupported_platform: {
    next_action:
      "The device service does not run on the target's platform (details.os, details.arch); enroll a supported machine.",
  },
} as const satisfies Readonly<Record<string, CodeEntry>>
