import { LocalApiError } from "../local-api/errors.ts"
import type { SecureFile } from "../local-api/access.ts"
import {
  applyExactDacl,
  type DaclDescription,
  describeDacl,
  exactDaclVerdict,
  parseSddl,
  type PowerShellRunner,
  runPowerShell,
} from "../local-api/dacl.ts"
import { OWNER_ONLY_SID_SLOT, ownerOnlySddl } from "./owner-only-sddl.ts"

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

// One PowerShell process for the whole pass (#15784): every start of Windows PowerShell costs about a second on a cold
// machine, and a pass of separate scripts (SID, apply, read-back with its C# compile, alias) for each entry made each omo
// command spend many of them. Each entry gets the shared owner-only SDDL (owner-only-sddl.ts, the same string the
// in-process pass writes): icacls sets the owner (it enables the restore privilege an elevated token holds disabled, so
// the owner is the user's SID, never Administrators), then the DACL is set from the SDDL. Read back Windows' raw descriptor
// without compiling a C# reader on first use or projecting the ACEs through Get-Acl. Inputs travel in the environment.
// The entry list is parsed into a variable before the loop: Windows PowerShell 5.1 sends a JSON array down a pipeline
// as ONE object, so `@($json | ConvertFrom-Json)` looped once over every path at once (#15784).
const OWNER_ONLY_PASS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Cold Windows PowerShell can stall discovering the first unqualified cmdlet. Activate the OS reader directly
# and load the two inbox modules this pass uses by their installed paths instead of searching PSModulePath.
$readerType = [Type]::GetTypeFromProgID('ADsSecurityUtility', $true)
$reader = [Activator]::CreateInstance($readerType)
$utilityManifest = [IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1')
$managementManifest = [IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Management.psd1')
Import-Module -Name $utilityManifest -ErrorAction Stop
Import-Module -Name $managementManifest -ErrorAction Stop
$reader.SecurityMask = 5 # OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$read = @()
$entries = ConvertFrom-Json -InputObject $env:LA_ENTRIES
foreach ($entry in $entries) {
  $sddl = $entry.sddl.Replace($env:LA_SID_SLOT, $sid)
  $ownerSet = & { $ErrorActionPreference = 'Continue'; & icacls.exe $entry.path /setowner "*$sid" 2>&1 | ForEach-Object { "$_" } }
  if ($LASTEXITCODE -ne 0) { throw "setowner failed: $ownerSet" }
  $item = Get-Item -LiteralPath $entry.path -Force
  $security = $item.GetAccessControl('Access')
  $security.SetSecurityDescriptorSddlForm($sddl, 'Access')
  $item.SetAccessControl($security)
  # ADS_PATH_FILE, ADS_SD_FORMAT_RAW: read the descriptor from the file, not from the object we wrote.
  $raw = $reader.GetSecurityDescriptor($entry.path, 1, 2)
  $bytes = [byte[]]($raw | ForEach-Object { $_ -band 255 })
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($bytes, 0)
  $read += [pscustomobject]@{ index = [int]$entry.index; sddl = $descriptor.GetSddlForm('Owner,Access') }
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
    LA_SID_SLOT: OWNER_ONLY_SID_SLOT,
    LA_ENTRIES: JSON.stringify(
      entries.map((entry, index) => ({ ...entry, index, sddl: ownerOnlySddl(OWNER_ONLY_SID_SLOT, entry.kind) })),
    ),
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
  // Rows come back in the order the entries went in, each echoing the index it was given (an ASCII integer survives any
  // console code page, where a non-ASCII path does not), and are matched by that position; a missing row or an index out
  // of place fails closed.
  const read = Array.isArray(parsed.entries) ? (parsed.entries as { index?: unknown; sddl?: unknown }[]) : []
  if (read.length !== entries.length) throw insecure("the owner-only pass did not read every entry back")
  const alias = typeof token === "string" ? /^O:(S-1-\d+(?:-\d+)+|[A-Z]{2})$/.exec(token.trim())?.[1] : undefined
  for (const [index, entry] of entries.entries()) {
    if (read[index]?.index !== index) throw insecure("the owner-only pass read its entries back out of order")
    const sddl = read[index]?.sddl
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
