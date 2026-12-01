// One listed device's memory sync as this device can prove it (#15647, #15907). The service's `syncing` is a device's
// switch, on as soon as a join starts and on for a device that left, so a row reads `syncing` only for a principal the
// verified chain names as a member. Pure: the chain walk that produces the member set lives in device-membership.ts,
// so a bundle that only decides rows never carries the chain or its crypto.

/** A listed device's sync: a member with its switch on, its switch off, not a member, or not provable here. */
export type RowSync = "syncing" | "off" | "not_member" | "unknown"

export interface ListedRow {
  readonly current: boolean
  readonly syncing?: boolean
  readonly syncPrincipal?: string | null
}

/** What this device knows of itself, from its own pin and switch files; absent when they could not be read. */
export type OwnState = { readonly joined: boolean; readonly switch: "on" | "off" } | undefined

/**
 * One row's sync. This device's own row takes its local state first: a switch that is off, or no pin, is decided
 * here whatever the service says. Every row then needs the service's switch on and a principal the verified chain
 * lists as a member; an older service, a row without a principal field, or an unknown member set is `unknown`.
 */
export function rowSync(row: ListedRow, own: OwnState, members: ReadonlySet<string> | null): RowSync {
  if (row.current && own !== undefined) {
    if (own.switch === "off") return "off"
    if (!own.joined) return "not_member"
  }
  if (row.syncing === undefined) return "unknown"
  if (!row.syncing) return "off"
  if (row.syncPrincipal === null) return "not_member"
  if (row.syncPrincipal === undefined || members === null) return "unknown"
  return members.has(row.syncPrincipal) ? "syncing" : "not_member"
}
