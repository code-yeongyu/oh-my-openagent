import type { CodeEntry } from "./code-entry"

export const ACCOUNT_DEVICE_CODES = {
  accounts_unreachable: {
    namespaces: ["account", "devices"],
    next_action:
      "The sign-in page did not answer; check the network or the accounts origin, then call account.signIn again.",
  },
  already_signed_in: {
    namespaces: ["account"],
    next_action: "This device is signed in; call account.whoami, or account.signOut before signing in again.",
  },
  device_limit: {
    namespaces: ["account", "devices"],
    next_action:
      "The account is at its device limit; revoke one listed in details (devices.revoke), then sign in again.",
  },
  machine_exists: {
    namespaces: ["account", "devices"],
    next_action: "This machine already has a device on the account; sign in with replace to take it over.",
  },
  account_mismatch: {
    namespaces: ["sync"],
    next_action: "This memory waits for the account in details.account; sign in to that account to choose for it.",
  },
  approval_denied: {
    namespaces: ["devices", "sync"],
    next_action: "The person declined; nothing changed.",
  },
  approval_expired: {
    namespaces: ["devices", "sync"],
    next_action: "Start again; the approval window passed.",
  },
  conflict: {
    namespaces: ["sync"],
    next_action:
      "The device's or the account's state does not allow this; details.reason says which, and the message what to do.",
  },
  count_changed: {
    namespaces: ["sync"],
    next_action: "Call sync.ownership.list again and show the person the new count in details.files before choosing.",
  },
  credential_store_locked: {
    namespaces: ["account", "devices"],
    next_action: "Unlock the credential store, then retry.",
  },
  credential_store_unavailable: {
    namespaces: ["account", "devices"],
    next_action: "Call account.store.status to see where credentials live, then retry.",
  },
  desktop_sign_in: {
    namespaces: ["account", "devices"],
    next_action: "This machine is signed in through the desktop app; act there.",
  },
  device_revoked_here: {
    namespaces: ["devices"],
    next_action:
      "The target holds a sign-in to a device this account revoked (details.deviceId); sign the target out, then call devices.enroll again.",
  },
  device_service_off: {
    namespaces: ["devices"],
    next_action:
      "The target signed in but its device service is not on; turn it on there, then call devices.enroll again.",
  },
  install_failed: {
    namespaces: ["devices"],
    next_action: "omo could not be installed on the target; install it there, then call devices.enroll again.",
  },
  not_online_before_deadline: {
    namespaces: ["devices"],
    next_action:
      "The new device did not come online in time; check its device service (details.sessionBound), then call devices.enroll again.",
  },
  service_refused: {
    namespaces: ["account", "sync"],
    next_action: "Read details for the account service's reason.",
  },
  session_ended: {
    namespaces: ["account"],
    next_action: "The session ended; open it again with threads.create.",
  },
  signed_in_elsewhere: {
    namespaces: ["devices"],
    next_action: "The target is signed in to another account; sign it out there, then call devices.enroll again.",
  },
  target_auth_failed: {
    namespaces: ["devices"],
    next_action:
      "The target refused this caller's credentials; give it a key or login it accepts, then call devices.enroll again.",
  },
  target_host_unverified: {
    namespaces: ["devices"],
    next_action:
      "The target's host key is unknown or changed; check it out of band and trust it, then call devices.enroll again.",
  },
  target_unreachable: {
    namespaces: ["devices"],
    next_action: "The target could not be reached; check the machine and its network, then call devices.enroll again.",
  },
  unsupported_platform: {
    namespaces: ["devices"],
    next_action:
      "The device service does not run on the target's platform (details.os, details.arch); enroll a supported machine.",
  },
} as const satisfies Readonly<Record<string, CodeEntry>>
