import { LocalApiError } from "../local-api/errors.ts"
import type { SecureFile } from "../local-api/access.ts"
import {
  APPLY_DACL_SCRIPT,
  applyExactDacl,
  type DaclDescription,
  DESCRIBE_DACL_SCRIPT,
  describeDacl,
  exactDaclVerdict,
  parseSddl,
  type PowerShellRunner,
  runPowerShell,
} from "../local-api/dacl.ts"

// omo's Windows exact-DACL writer for the files it installs (#12023), over the vendored dacl.ts. The vendored verdict
// compares against the literal SID only, but SDDL prints some users by an alias (the built-in Administrator, RID 500,
// as LA, the windows-latest runner user), so a DACL written for that user would never verify. This accepts exactly the
// alias Windows prints for the user SID. The apply itself (icacls /setowner, then SetAccessControl with the DACL only)
// and the error line a failed apply names are the vendored ones since relay-daemon#1452 took them from #14101.

const SID_TOKEN_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
(New-Object System.Security.AccessControl.RawSecurityDescriptor("O:$env:LA_SID")).GetSddlForm('Owner')
`

// The SDDL token for userSid on this machine (an alias such as "LA", or the SID itself); undefined when it cannot be
// read, so the verdict then accepts the literal SID only.
export const userSidToken = async (
  userSid: string,
  run: PowerShellRunner = runPowerShell,
): Promise<string | undefined> => {
  const { code, out } = await run(SID_TOKEN_SCRIPT, { LA_SID: userSid })
  const match = code === 0 ? /^O:(S-1-\d+(?:-\d+)+|[A-Z]{2})$/.exec(out.trim()) : null
  return match?.[1]
}

// The vendored verdict with `userAlias` read as the user: the alias is mapped to the SID before the exact comparison.
export const aliasedDaclVerdict = (
  dacl: DaclDescription,
  userSid: string,
  kind: "dir" | "file",
  userAlias?: string,
): boolean => {
  const asSid = (token: string): string => (userAlias !== undefined && token === userAlias ? userSid : token)
  return exactDaclVerdict(
    { ...dacl, owner: asSid(dacl.owner), aces: dacl.aces.map((ace) => ({ ...ace, sid: asSid(ace.sid) })) },
    userSid,
    kind,
  )
}

// Fails closed: a DACL that cannot be read back is not exact.
export const verifyExactDacl = async (
  path: string,
  userSid: string,
  kind: "dir" | "file",
  run: PowerShellRunner = runPowerShell,
): Promise<boolean> => {
  let dacl: DaclDescription
  try {
    dacl = await describeDacl(path, run)
  } catch (error) {
    if (error instanceof LocalApiError) return false
    throw error
  }
  return aliasedDaclVerdict(dacl, userSid, kind, await userSidToken(userSid, run))
}

/** An entry the owner-only pass protects. */
export type OwnerOnlyEntry = { readonly path: string; readonly kind: "dir" | "file" }

/** Who the pass verified the entries for: the user's SID and its `DOMAIN\\user` account name. */
export type OwnerOnlyVerified = { readonly sid: string; readonly account: string }

// The SDDL reader's type definition, without the vendored script's own read of $env:LA_PATH.
const SDDL_READER = DESCRIBE_DACL_SCRIPT.slice(0, DESCRIBE_DACL_SCRIPT.lastIndexOf("[LaSddl]::Read"))

// One PowerShell process for the whole pass (#15784): every start of Windows PowerShell costs about a second on a cold
// machine, and a pass of separate scripts (SID, apply, read-back with its C# compile, alias) for each entry made each omo
// command spend many of them. The apply is the vendored script, run per entry as a script block; the read-back is the
// vendored Win32 reader; the verdict is judged here, as windowsSecureFile judges it. Inputs travel in the environment.
// The entry list is parsed into a variable before the loop: Windows PowerShell 5.1 sends a JSON array down a pipeline
// as ONE object, so `@($json | ConvertFrom-Json)` looped once over every path at once (#15784).
const OWNER_ONLY_PASS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${SDDL_READER}
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$apply = [scriptblock]::Create($env:LA_APPLY)
$read = @()
$entries = ConvertFrom-Json -InputObject $env:LA_ENTRIES
foreach ($entry in $entries) {
  $env:LA_PATH = $entry.path
  $env:LA_SID = $sid
  $env:LA_KIND = $entry.kind
  & $apply | Out-Null
  $read += [pscustomobject]@{ path = $entry.path; kind = $entry.kind; sddl = [LaSddl]::Read($entry.path) }
}
$token = (New-Object System.Security.AccessControl.RawSecurityDescriptor("O:$sid")).GetSddlForm('Owner')
[pscustomobject]@{ sid = $sid; account = $identity.Name; token = $token; entries = @($read) } | ConvertTo-Json -Compress -Depth 4
`

type PassOutput = {
  readonly sid?: unknown
  readonly account?: unknown
  readonly token?: unknown
  readonly entries?: unknown
}

const insecure = (message: string): LocalApiError =>
  new LocalApiError("insecure_state_dir", message, { insecure_cause: "dacl_not_exact" })

/**
 * Applies the exact protected DACL to every entry and reads each back, in one PowerShell process; answers who it verified
 * them for. Throws insecure_state_dir when the pass fails or an entry's DACL is not exactly one ACE for the user.
 */
export const windowsOwnerOnlyPass = async (
  entries: readonly OwnerOnlyEntry[],
  run: PowerShellRunner = runPowerShell,
): Promise<OwnerOnlyVerified> => {
  const { code, out } = await run(OWNER_ONLY_PASS_SCRIPT, {
    LA_APPLY: APPLY_DACL_SCRIPT,
    LA_ENTRIES: JSON.stringify(entries),
  })
  let parsed: PassOutput
  try {
    parsed = code === 0 ? (JSON.parse(out.trim()) as PassOutput) : {}
  } catch {
    parsed = {}
  }
  const { sid, account, token } = parsed
  if (typeof sid !== "string" || !/^S-1-[0-9-]+$/.test(sid) || typeof account !== "string")
    throw insecure("the owner-only pass did not complete")
  const read = Array.isArray(parsed.entries) ? (parsed.entries as { path?: unknown; sddl?: unknown }[]) : []
  const alias = typeof token === "string" ? /^O:(S-1-\d+(?:-\d+)+|[A-Z]{2})$/.exec(token.trim())?.[1] : undefined
  for (const entry of entries) {
    const sddl = read.find((row) => row.path === entry.path)?.sddl
    const dacl = typeof sddl === "string" ? parseSddl(sddl.trim()) : undefined
    if (dacl === undefined || !aliasedDaclVerdict(dacl, sid, entry.kind, alias))
      throw insecure("the DACL is not exactly one ACE for the user")
  }
  return { sid, account }
}

// Applies and verifies over every entry it is given, whatever its origin, as before relay-daemon#1480's vendor; the
// vendored windowsSecureFile's refusal of a planted "existing" entry is not adopted for the release dirs here.
export const windowsSecureFile =
  (userSid: string, run: PowerShellRunner = runPowerShell): SecureFile =>
  async (path, kind) => {
    const target = kind === "dir" ? "dir" : "file"
    await applyExactDacl(path, userSid, target, run)
    if (!(await verifyExactDacl(path, userSid, target, run)))
      throw new LocalApiError("insecure_state_dir", "the DACL is not exactly one ACE for the user")
  }
