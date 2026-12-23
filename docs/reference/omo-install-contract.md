# Install contract for the standalone omo binary

How a program that is not omo installs the standalone `omo` binary, finds it again, learns its
version, and updates it. A desktop app that ships its own copy of omo is the case this was written
for: it needs no finder of its own, no version probe and no polling.

The contract covers the standalone binary that `install.sh` and `install.ps1` install. An `omo-ai`
installed with npm or Bun, and a binary a system package manager owns, write no receipt and are
outside it.

## The three operations

| You want to | Do this | It is done when |
| :--- | :--- | :--- |
| Install omo into a directory you own | Run the installer with `OMO_INSTALL_DIR` set to that directory and `OMO_NO_MODIFY_PATH=1` | The installer exits 0 |
| Find it and read its version | Read `<directory>/.omo-install.json` | The file exists and has `"schema": 1` |
| Update it | Run `<binPath> update` | It exits 0 |

Nothing here needs a terminal, a login shell or `PATH`.

## The receipt

The installer writes one JSON file beside the launcher, `.omo-install.json`:

```json
{
  "schema": 1,
  "method": "standalone",
  "channel": "latest",
  "version": "5.1.92",
  "asset": "omo-linux-x64",
  "binPath": "/home/you/apps/acme/omo",
  "profileEdits": [],
  "installedAt": "2026-12-04T14:49:20Z"
}
```

| Field | Meaning |
| :--- | :--- |
| `schema` | `1`. A receipt without it was written before this contract; see [Older installs](#older-installs). |
| `method` | `standalone`. |
| `channel` | `latest`, `beta`, or `pinned` when the installer was given an exact version. After an update it is the channel the binary now follows: `beta` stays `beta`, `pinned` becomes `latest`. |
| `version` | The release that runs at `binPath`, as `omo --version` prints it. |
| `asset` | The release file that was installed, for example `omo-darwin-arm64`. |
| `binPath` | The absolute path of the launcher: `omo`, or `omo.exe` on Windows. |
| `profileEdits` | The shell profiles the installer edited. Empty with `OMO_NO_MODIFY_PATH=1`, and always empty on Windows. |
| `installedAt` | When the binary at `binPath` was put there, in UTC. |

What you may rely on:

- **It belongs to one install.** An install into another directory writes its own receipt and never
  touches this one.
- **It is written last.** The installer writes it after it has verified the checksum, put the launcher
  in place and run `<launcher> --version` successfully. That run also unpacks the binary's runtime
  into `~/.omo/binary-runtime/<version>/`. So a receipt with `"schema": 1` means the launcher is
  there, has run, and is ready to start.
- **It stays true.** Each time the launcher starts, it rewrites a receipt that names it and no longer
  states its version. `omo update` ends by running the new launcher once, so the receipt names the new
  version before `omo update` returns. The same holds for the daily update check of an interactive
  session, and for a binary copied over the launcher by hand, from its first run.
- **It is replaced in one step.** A reader sees the old receipt or the new one, never part of either.
- **It is valid JSON** whatever characters the path contains.
- **Fields are only added.** A reader takes the fields it knows and ignores the rest. A change that
  breaks a reader gets a new `schema` number.

`~/.omo/install.json` (`%USERPROFILE%\.omo\install.json`) holds the same record for the most recent
installer run in that home, whichever directory it installed into. It is kept for programs that
already read it. A program that installed into its own directory reads the receipt in that directory.

## Install

```bash
# macOS, Linux, WSL
curl -fsSL --proto '=https' -o install.sh https://get.omo.dev/install.sh
OMO_INSTALL_DIR="$HOME/apps/acme" OMO_NO_MODIFY_PATH=1 sh install.sh
```

```powershell
# Windows
$env:OMO_INSTALL_DIR = "$HOME\apps\acme"; $env:OMO_NO_MODIFY_PATH = '1'
& ([scriptblock]::Create((irm https://get.omo.dev/install.ps1)))
```

- `OMO_INSTALL_DIR` is where the launcher and its receipt go. With a directory of your own, the
  installer never overwrites an `omo` the user installed for themselves.
- `OMO_NO_MODIFY_PATH=1` leaves every shell profile and the Windows user `PATH` alone.
- The first argument picks `latest` (the default), `beta` or an exact version.
- Download the script whole, then run it. A download cut short then runs nothing.
- Running it again is safe. When the launcher already has the release's checksum it downloads
  nothing more and writes the receipt again.
- A run that fails exits non-zero and writes no receipt. A failed download or checksum leaves the
  previous launcher in place. If the new launcher is in place but does not answer `--version`, the
  receipt still describes the previous one; run the installer again.

The installer needs `bash` and `curl` or `wget` on macOS and Linux, and PowerShell 5.1 or later on
Windows. [Install OmO](../guide/install.md) describes what a person sees.

## Update

```bash
"$binPath" update
```

- Exit 0: the launcher is the newest release of its channel or newer, and the receipt states it. The
  receipt's `channel` decides: `beta` follows the newest release of either kind, `latest` and `pinned`
  move only to the version that was promoted to stable. Without a receipt, a prerelease version
  follows `beta` and any other version `latest`. An update never installs an older release.
- Exit 1: the launcher was not updated, and one line says why. When a download or install step
  failed, the line is `omo update: <code>: <reason>` on stderr, with one of `directory_not_writable`,
  `update_in_progress`, `download_failed`, `integrity_failed`, `verification_failed`,
  `install_failed` or `rollback_failed`. The previous launcher is back in place, except after
  `rollback_failed`, whose line names the file that holds it.
- Two updates of one launcher never run at once: the second answers `update_in_progress`.
- The download is checked against the release `SHA256SUMS`, and on macOS against its code signature.
  The previous launcher is kept until the new one has answered `--version`, and is put back if it
  does not.

Running the installer again with the same `OMO_INSTALL_DIR` updates it too, and is the way to move
to another channel or an exact version.

## Reading it from a program

```ts
import { readFileSync } from "node:fs"
import { join } from "node:path"

type OmoInstall = { binPath: string; version: string }

/** The omo installed in `dir`, or null when there is none (or one from before the contract). */
function omoInstalledIn(dir: string): OmoInstall | null {
  let text: string
  try {
    text = readFileSync(join(dir, ".omo-install.json"), "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
  const receipt: unknown = JSON.parse(text)
  if (typeof receipt !== "object" || receipt === null) return null
  const { schema, binPath, version } = Object.fromEntries(Object.entries(receipt))
  if (schema !== 1 || typeof binPath !== "string" || typeof version !== "string") return null
  return { binPath, version }
}
```

`null` means run the installer. A `version` below the one you need means run `<binPath> update`.
After either one exits 0, read the receipt again. To follow a change made while your program runs,
watch the directory for the receipt being replaced; there is nothing to poll.

## Older installs

An installer from before this contract wrote only `~/.omo/install.json`, without `schema`, and
nothing kept its `version` true after an update. For such an install:

- Its `binPath` is still the launcher.
- The first start of a launcher that has this contract stamps `"schema": 1` on the receipts that
  name it and corrects their version. `<binPath> update` is such a start once it has installed a
  release with the contract.
- The receipt beside the launcher appears on the next installer run for that directory.

## Where it lives in the code

| Part | File |
| :--- | :--- |
| Installer writes the receipts | `packages/get-worker/scripts/install.sh` `write_receipt`, `install.ps1` `Write-OmoReceipt` |
| Launcher keeps them true | `packages/omo-native/install-receipt.ts`, called from `launcher-provision.ts` on every launcher start |
| Verified update | `packages/omo-native/compiled-update.ts`, `compiled-update-install.ts` |
