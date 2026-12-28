/** A device the account still lists as signed in; `current` is the device whose token made the request. */
export type LiveDevice = {
  readonly id: string
  readonly name: string
  readonly kind?: string
  readonly platform?: string
  readonly createdAt?: string
  readonly lastSeenAt?: string
  readonly machineBound?: boolean
  /** Whether the device takes part in the account's memory sync; absent when the service is older than the field. */
  readonly syncing?: boolean
  /**
   * The id memory sync names this device by (derived from its signing key), as the service lists it: null when its key
   * is not one a sync keyring could hold, absent when the service is older than the field.
   */
  readonly syncPrincipal?: string | null
  readonly current: boolean
}
