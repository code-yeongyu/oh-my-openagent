// The one security descriptor every owner-only write sets (#15784), by both the in-process (bun:ffi) pass and the
// PowerShell pass, so the two write the identical string: owned by the user, and a protected DACL (no inherited ACE)
// holding one FullControl ACE for the user, which a directory's children inherit.

export type OwnerOnlyKind = "dir" | "file"

/** The PowerShell pass learns the SID in its own process and puts it where this marker stands. */
export const OWNER_ONLY_SID_SLOT = "%SID%"

export const ownerOnlySddl = (sid: string, kind: OwnerOnlyKind): string =>
  `O:${sid}D:PAI(A;${kind === "dir" ? "OICI" : ""};FA;;;${sid})`
