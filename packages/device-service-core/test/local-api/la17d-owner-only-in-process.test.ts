import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { parseSddl, runPowerShell } from "../../src/local-api/dacl.ts"
import { chooseInProcessPass } from "../../src/owner-only.ts"
import {
  FfiCallError,
  ffiCurrentUser,
  ffiOwnerOnlyPass,
  ffiReadSddl,
  ffiSidToken,
  loadWindowsSecurityApi,
  type WindowsSecurityApi,
} from "../../src/release/windows-dacl-ffi.ts"
import { aliasedDaclVerdict, verifyExactDacl, windowsOwnerOnlyPass } from "../../src/release/windows-dacl.ts"
import { cleanup, freshStateDir } from "./support.ts"
import { EVERYONE, icacls } from "./support-windows.ts"

afterEach(cleanup)

const windowsOnly = test.skipIf(process.platform !== "win32")
const SLOW_MS = 120_000
const SECOND_USER = "omoqa2"

const api = async (): Promise<WindowsSecurityApi> => {
  const loaded = await loadWindowsSecurityApi()
  if (loaded === undefined) throw new Error("bun:ffi did not load advapi32/kernel32 on Windows")
  return loaded
}

const withEveryoneGrant = async (parent: string, name: string) => {
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "custody.jsonl")
  writeFileSync(file, "")
  await icacls(dir, "/grant", `${EVERYONE}:(OI)(CI)(R)`)
  await icacls(file, "/grant", `${EVERYONE}:(R)`)
  return [
    { path: dir, kind: "dir" as const },
    { path: file, kind: "file" as const },
  ]
}

// #15784 (security and platform contract): the owner-only pass in-process, on real Windows.
describe("LA17d the owner-only pass in-process on Windows", () => {
  windowsOnly(
    "the in-process and PowerShell passes write the identical SDDL, and both read back exact",
    async () => {
      const win = await api()
      const root = freshStateDir()
      const viaFfi = await withEveryoneGrant(root, "via-ffi")
      const viaPowerShell = await withEveryoneGrant(root, "via-powershell")
      const user = ffiOwnerOnlyPass(win, viaFfi)
      await windowsOwnerOnlyPass(viaPowerShell)
      for (const [index, entry] of viaFfi.entries()) {
        expect(ffiReadSddl(win, entry.path)).toBe(ffiReadSddl(win, viaPowerShell[index]?.path ?? ""))
        expect(await verifyExactDacl(entry.path, user.sid, entry.kind)).toBe(true)
      }
    },
    SLOW_MS,
  )

  windowsOnly(
    "paths with spaces, non-ASCII names and the \\\\?\\ prefix read back exact on both passes",
    async () => {
      const win = await api()
      const root = freshStateDir()
      for (const name of ["with spaces", "계정 상태 ü"]) {
        const user = ffiOwnerOnlyPass(win, await withEveryoneGrant(root, `${name} ffi`))
        await windowsOwnerOnlyPass(await withEveryoneGrant(root, `${name} ps`))
        for (const suffix of ["ffi", "ps"])
          expect(await verifyExactDacl(join(root, `${name} ${suffix}`), user.sid, "dir")).toBe(true)
      }
      const long = `\\\\?\\${join(root, "long", "x".repeat(120), "y".repeat(120))}`
      const longEntries = await withEveryoneGrant(
        `\\\\?\\${join(root, "long")}`,
        join("x".repeat(120), "y".repeat(120)),
      )
      const user = ffiOwnerOnlyPass(win, longEntries)
      expect(
        aliasedDaclVerdict(
          parseSddl(ffiReadSddl(win, long)) ?? { sddl: "", owner: "", protected: false, flags: "", aces: [] },
          user.sid,
          "dir",
          ffiSidToken(win, user.sid),
        ),
      ).toBe(true)
      await windowsOwnerOnlyPass(longEntries)
      expect(await verifyExactDacl(long, user.sid, "dir")).toBe(true)
    },
    SLOW_MS,
  )

  windowsOnly(
    "the owner is the user's own SID: elevated, where new items belong to Administrators, and as a standard user",
    async () => {
      const win = await api()
      const user = ffiCurrentUser(win)
      const root = freshStateDir()
      const elevated = join(root, "elevated")
      mkdirSync(elevated)
      ffiOwnerOnlyPass(win, [{ path: elevated, kind: "dir" }])
      const after = parseSddl(ffiReadSddl(win, elevated))?.owner
      expect(after).toBe(ffiSidToken(win, user.sid))
      expect(after).not.toBe("BA")

      const password = process.env["OMOQA2_PASSWORD"] ?? ""
      if (password === "") throw new Error("the Windows CI job creates omoqa2 and exports OMOQA2_PASSWORD")
      const work = join(root, "standard")
      mkdirSync(work)
      await icacls(work, "/grant", `${SECOND_USER}:(OI)(CI)(F)`)
      const entry = join(work, "entry.ts")
      const src = join(import.meta.dir, "..", "..", "src").replaceAll("\\", "/")
      writeFileSync(
        entry,
        `import { windowsOwnerOnly } from ${JSON.stringify(`${src}/owner-only.ts`)}
import { ffiReadSddl, loadWindowsSecurityApi } from ${JSON.stringify(`${src}/release/windows-dacl-ffi.ts`)}
const target = process.argv[2] ?? ""
const verified = await windowsOwnerOnly?.([{ path: target, kind: "dir" }])
const api = await loadWindowsSecurityApi()
console.log(JSON.stringify({ ...verified, sddl: api === undefined ? "" : ffiReadSddl(api, target) }))
`,
      )
      const binary = join(work, "owner-only.exe")
      const built = Bun.spawnSync([process.execPath, "build", "--compile", entry, "--outfile", binary], {
        stderr: "pipe",
      })
      expect(built.exitCode).toBe(0)
      const target = join(work, "target")
      mkdirSync(target)
      const ran = await runPowerShell(
        String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Not Start-Process -Credential: it returns Process.GetProcessById(pid) after closing the handle CreateProcessWithLogonW
# gave it, so ExitCode rests on a later OpenProcess on another user's process and can come back empty (#16296). A
# Process started here keeps that creation handle, so ExitCode is read from it.
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $env:LA_BINARY
$start.Arguments = '"' + $env:LA_TARGET + '"'
$start.WorkingDirectory = $env:LA_WORK
$start.UserName = $env:LA_USER
$start.Domain = '.'
$start.Password = ConvertTo-SecureString $env:LA_PASSWORD -AsPlainText -Force
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$process = [System.Diagnostics.Process]::Start($start)
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
Write-Output ("exit=" + $process.ExitCode)
Write-Output $stdout
$process.Dispose()
`,
        { LA_USER: SECOND_USER, LA_PASSWORD: password, LA_WORK: work, LA_BINARY: binary, LA_TARGET: target },
      )
      try {
        // The target is readable by the standard user alone now, so its own run reports the DACL it read back.
        const verified = JSON.parse(ran.out.trim().split(/\r?\n/).at(-1) ?? "{}") as { sid?: string; sddl?: string }
        expect({
          code: ran.code,
          exit: ran.out.includes("exit=0"),
          out: ran.out.includes("exit=0") ? "" : `${ran.out}${ran.err}`,
        }).toEqual({ code: 0, exit: true, out: "" })
        expect(verified.sid).toMatch(/^S-1-5-21-/)
        expect(verified.sid).not.toBe(user.sid)
        const standard = parseSddl(verified.sddl ?? "")
        expect(standard?.owner).toBe(verified.sid)
        expect(standard === undefined ? false : aliasedDaclVerdict(standard, verified.sid ?? "", "dir")).toBe(true)
      } finally {
        // Taken back for cleanup: an exact owner-only DACL for another user keeps even an elevated runner out.
        Bun.spawnSync(["takeown", "/f", target, "/r", "/d", "y"], { stdout: "ignore", stderr: "ignore" })
        Bun.spawnSync(["icacls", target, "/reset", "/t", "/c"], { stdout: "ignore", stderr: "ignore" })
      }
    },
    SLOW_MS,
  )

  windowsOnly(
    "a Win32 call that fails (a missing path) throws FfiCallError, not a crash or a silent pass",
    async () => {
      const win = await api()
      const missing = join(freshStateDir(), "missing")
      expect(() => ffiReadSddl(win, missing)).toThrow(FfiCallError)
      expect(() => ffiOwnerOnlyPass(win, [{ path: missing, kind: "dir" }])).toThrow(FfiCallError)
    },
  )

  windowsOnly(
    "this process chooses the in-process pass, and a pass over three entries takes well under a second",
    async () => {
      const pass = await chooseInProcessPass()
      expect(pass).toBeDefined()
      const entries = await withEveryoneGrant(freshStateDir(), "timed")
      const started = performance.now()
      pass?.([...entries, { path: join(entries[0]?.path ?? "", "custody.jsonl"), kind: "file" }])
      expect(performance.now() - started).toBeLessThan(1_000)
    },
  )
})
