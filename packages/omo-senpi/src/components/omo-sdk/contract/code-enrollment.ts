import type { CodeEntry } from "./code-entry"

export const ENROLLMENT_CODES = {
  access_not_open: {
    namespaces: ["devices"],
    next_action: "The account's access to OmO is not open yet; call devices.enroll again once it is.",
  },
  clock_skew: {
    namespaces: ["devices"],
    next_action: "A clock is off from the service's (details name which); set it, then call devices.enroll again.",
  },
  email_unverified: {
    namespaces: ["devices"],
    next_action: "Verify the account's email address, then call devices.enroll again with via invite.",
  },
  invite_refused: {
    namespaces: ["devices"],
    next_action: "The service refused the device invite; call devices.enroll again for a new one.",
  },
  issuer_mismatch: {
    namespaces: ["devices"],
    next_action:
      "The target's OmO service is not the one this account's invite was minted for; point the target at this account's service, then call devices.enroll again.",
  },
  invites_off: {
    namespaces: ["devices"],
    next_action: "Device invites are turned off for this account; turn them on, or call devices.enroll with via code.",
  },
  invites_unavailable: {
    namespaces: ["devices"],
    next_action: "The account service takes no device invites; call devices.enroll with via code.",
  },
  key_known: {
    namespaces: ["devices"],
    next_action: "The account already knows the target's new key; call devices.enroll again.",
  },
  not_a_machine_device: {
    namespaces: ["devices"],
    next_action: "Only a signed-in CLI or desktop device invites a machine; call devices.enroll from one.",
  },
  rate_limited: {
    namespaces: ["devices"],
    next_action: "This device minted too many invites; wait details.retryAfterSeconds, then call devices.enroll again.",
  },
  target_device_service_install_failed: {
    namespaces: ["devices"],
    next_action:
      "The target signed in but its device service did not install or is held closed (details.state); run omo remote enable on the target to see why, fix it, then call devices.enroll again.",
  },
  target_omo_outdated: {
    namespaces: ["devices"],
    next_action: "The target's omo takes no device invite; update omo there, or call devices.enroll with via code.",
  },
  grant_unknown: {
    namespaces: ["devices"],
    next_action:
      "The account has no such enrollment grant; the person mints one on the account page, then call devices.enroll with it.",
  },
  grant_revoked: {
    namespaces: ["devices"],
    next_action: "The person revoked this enrollment grant; they mint a new one, then call devices.enroll with it.",
  },
  grant_expired: {
    namespaces: ["devices"],
    next_action: "This enrollment grant expired; the person mints a new one, then call devices.enroll with it.",
  },
  grant_exhausted: {
    namespaces: ["devices"],
    next_action:
      "This enrollment grant enrolled all its devices (details.used of details.limit); the person mints a new one, then call devices.enroll with it.",
  },
  grant_name_prefix: {
    namespaces: ["devices"],
    next_action:
      "Call devices.enroll again with a deviceName that starts with details.namePrefix, or with none (the prefix is then applied).",
  },
  grant_provider: {
    namespaces: ["devices"],
    next_action:
      "This enrollment grant is for another box provider; call devices.enroll with the provider it names, or the person mints one for this provider.",
  },
} as const satisfies Readonly<Record<string, CodeEntry>>
