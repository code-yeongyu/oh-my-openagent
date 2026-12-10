/** The refusal codes an address resolution answers (design section 5); they are omo's thread error codes. */
export type RefusalCode =
  | "invalid_arguments"
  | "caller_context_missing"
  | "not_found"
  | "ambiguous_target"
  | "device_offline"
  | "device_unavailable"
  | "scope_denied"

/** A device as a refusal lists it. */
export type DeviceCandidate = { readonly device: string; readonly name: string; readonly online: boolean }

/**
 * Why a device that does not list a thread could not be asked whether it holds it (#14280): this device has no account
 * connection, its service carries no wake (so it makes no probe), or it makes no single probe.
 */
export type NotAskedReason = "remote_unavailable" | "wake_unavailable" | "lookup_unavailable"

/** A device row as the roster names it. */
export type DeviceRow = {
  readonly id: string
  readonly name: string
  readonly online: boolean
  readonly last_seen_ms?: number | null
}

/**
 * Every typed refusal as plain data: its code, a `reason` naming the condition, and the `details` a caller reads. The
 * caller words the message (it knows its own tool names); `typed` is the text the caller passed, when it names a device.
 */
export type AddressRefusal =
  | {
      readonly code: "not_found"
      readonly reason: "no_device"
      readonly typed: string
      readonly details: {
        readonly kind: "device"
        readonly device: string
        readonly candidates: readonly DeviceCandidate[]
      }
    }
  | {
      readonly code: "ambiguous_target"
      readonly reason: "devices_share_name" | "devices_share_prefix"
      readonly typed: string
      readonly details: {
        readonly kind: "device"
        readonly device: string
        readonly candidates: readonly DeviceCandidate[]
      }
    }
  | {
      readonly code: "device_offline"
      readonly reason: "device_offline"
      readonly typed: string
      readonly details: {
        readonly device: string
        readonly device_name: string
        readonly last_seen: number | null
        readonly candidates: readonly DeviceCandidate[]
      }
    }
  | {
      readonly code: "device_unavailable"
      readonly reason: "listing_incomplete" | "device_unanswered"
      readonly details: {
        readonly reason: "listing_incomplete" | "device_unanswered"
        readonly devices: readonly string[]
        readonly device_names: readonly string[]
        readonly device_reasons?: Readonly<Record<string, string>>
      }
    }
  | {
      readonly code: "device_unavailable"
      readonly reason: NotAskedReason
      readonly details: {
        readonly reason: NotAskedReason
        readonly thread: string
        readonly device: string
        readonly device_name: string
      }
    }
  | {
      readonly code: "not_found"
      readonly reason: "no_thread_on_device"
      readonly details: {
        readonly kind: "thread"
        readonly thread: string
        readonly device: string
        readonly device_name: string
      }
    }

const CANDIDATE_LIMIT = 10

const deviceCandidates = (rows: readonly DeviceRow[]): readonly DeviceCandidate[] =>
  rows.slice(0, CANDIDATE_LIMIT).map((row) => ({ device: row.id, name: row.name, online: row.online }))

/** A device as every message names it: `name (id)`, or the id alone when its name is empty or the id itself. */
export const deviceLabel = (device: { readonly id: string; readonly name: string }): string =>
  device.name === "" || device.name === device.id ? device.id : `${device.name} (${device.id})`

export const noDevice = (typed: string, devices: readonly DeviceRow[]): AddressRefusal => ({
  code: "not_found",
  reason: "no_device",
  typed,
  details: { kind: "device", device: typed, candidates: deviceCandidates(devices) },
})

export const devicesShare = (
  by: "devices_share_name" | "devices_share_prefix",
  typed: string,
  matches: readonly DeviceRow[],
): AddressRefusal => ({
  code: "ambiguous_target",
  reason: by,
  typed,
  details: { kind: "device", device: typed, candidates: deviceCandidates(matches) },
})

export const deviceOffline = (typed: string, device: DeviceRow, matched: readonly DeviceRow[]): AddressRefusal => ({
  code: "device_offline",
  reason: "device_offline",
  typed,
  details: {
    device: device.id,
    device_name: device.name,
    last_seen: device.last_seen_ms ?? null,
    candidates: deviceCandidates(matched),
  },
})

export const devicesSilent = (
  reason: "listing_incomplete" | "device_unanswered",
  devices: readonly { readonly id: string; readonly name: string; readonly reason?: string }[],
): AddressRefusal => {
  const reasons = devices.flatMap((device) =>
    device.reason === undefined ? [] : [[device.id, device.reason] as const],
  )
  return {
    code: "device_unavailable",
    reason,
    details: {
      reason,
      devices: devices.map((device) => device.id),
      device_names: devices.map((device) => device.name),
      ...(reasons.length === 0 ? {} : { device_reasons: Object.fromEntries(reasons) }),
    },
  }
}

export const deviceNotAsked = (
  reason: NotAskedReason,
  thread: string,
  device: { readonly id: string; readonly name: string },
): AddressRefusal => ({
  code: "device_unavailable",
  reason,
  details: { reason, thread, device: device.id, device_name: device.name },
})

export const noThreadOnDevice = (
  thread: string,
  device: { readonly id: string; readonly name: string },
): AddressRefusal => ({
  code: "not_found",
  reason: "no_thread_on_device",
  details: { kind: "thread", thread, device: device.id, device_name: device.name },
})
