import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { reconcileInstallReceipts, SIDECAR_RECEIPT_NAME, type ReceiptIo } from "../install-receipt"

// Contract (docs/reference/omo-install-contract.md): a receipt that names a launcher states what runs there.
// The installer writes it; the launcher keeps it true on every start, whoever replaced the binary.
const installer = join(import.meta.dir, "..", "..", "get-worker", "scripts", "install.sh")
const REPLACED_AT = new Date("2026-12-02T16:41:45.490Z")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root)
})

/** A receipt as installers before the contract wrote it: no schema, and nothing refreshed it afterwards. */
const legacyReceipt = (binPath: string, fields: Record<string, unknown> = {}): string =>
  `${JSON.stringify(
    {
      method: "standalone",
      channel: "latest",
      version: "5.1.84",
      asset: "omo-linux-x64",
      binPath,
      profileEdits: [],
      installedAt: "2026-11-27T18:20:04Z",
      ...fields,
    },
    null,
    2,
  )}\n`

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-install-receipt-")))
  roots.push(root)
  const home = join(root, "home")
  const launcher = join(home, ".local", "bin", "omo")
  mkdirSync(dirname(launcher), { recursive: true })
  mkdirSync(join(home, ".omo"), { recursive: true })
  writeFileSync(launcher, "launcher bytes", { mode: 0o755 })
  utimesSync(launcher, REPLACED_AT, REPLACED_AT)
  return {
    home,
    omoHome: join(home, ".omo"),
    launcher,
    sidecar: join(dirname(launcher), SIDECAR_RECEIPT_NAME),
    homeReceipt: join(home, ".omo", "install.json"),
  }
}

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))

// A posix install as plain paths, for the cases that never touch the disk.
const OWNER_HOME = "/home/owner"
const OWNER_BIN = `${OWNER_HOME}/.local/bin`
const OWNER = {
  home: OWNER_HOME,
  omoHome: `${OWNER_HOME}/.omo`,
  launcher: `${OWNER_BIN}/omo`,
  sidecar: `${OWNER_BIN}/${SIDECAR_RECEIPT_NAME}`,
  homeReceipt: `${OWNER_HOME}/.omo/install.json`,
} as const

/** A file system held in memory, for a platform this host is not and for a write that fails. */
function memoryIo(files: Record<string, string>, unwritable?: string) {
  const writes: string[] = []
  const io: ReceiptIo = {
    read: (path) => files[path],
    write: (path, text) => {
      if (path === unwritable) throw new Error(`EACCES: permission denied, rename '${path}'`)
      writes.push(path)
      files[path] = text
    },
    modifiedAt: () => REPLACED_AT,
    realpath: (path) => path,
  }
  return { io, writes, files }
}

describe("install receipt reconciliation at launcher start", () => {
  test("#given both receipts name this launcher at an older version #when the launcher starts #then both state what runs there and keep the fields the launcher does not own", () => {
    // given
    const f = fixture()
    const stale = legacyReceipt(f.launcher, {
      channel: "pinned",
      asset: "omo-linux-x64-baseline",
      profileEdits: ["/home/owner/.bashrc"],
      note: "a field a newer installer wrote",
    })
    writeFileSync(f.sidecar, stale)
    writeFileSync(f.homeReceipt, stale)

    // when
    reconcileInstallReceipts({ launcher: f.launcher, version: "5.1.92", asset: "omo-linux-x64", omoHome: f.omoHome })

    // then
    const expected = {
      schema: 1,
      method: "standalone",
      channel: "latest",
      version: "5.1.92",
      asset: "omo-linux-x64",
      binPath: f.launcher,
      profileEdits: ["/home/owner/.bashrc"],
      installedAt: "2026-12-02T16:41:45Z",
      note: "a field a newer installer wrote",
    }
    expect(read(f.sidecar)).toEqual(expected)
    expect(read(f.homeReceipt)).toEqual(expected)
    // The swap leaves no temporary file beside the launcher.
    expect(readdirSync(dirname(f.launcher)).sort()).toEqual([SIDECAR_RECEIPT_NAME, "omo"])
  })

  test("#given a prerelease now runs at the launcher #when the launcher starts #then the receipt's channel is the one its updates follow", () => {
    // given
    const f = fixture()
    writeFileSync(f.sidecar, legacyReceipt(f.launcher))

    // when
    reconcileInstallReceipts({
      launcher: f.launcher,
      version: "5.2.0-beta.3",
      asset: "omo-linux-x64",
      omoHome: f.omoHome,
    })

    // then
    expect(read(f.sidecar)).toMatchObject({ version: "5.2.0-beta.3", channel: "beta" })
  })

  test("#given the home receipt names another install #when this launcher starts #then that receipt is left byte for byte and none is created here", () => {
    // given
    const f = fixture()
    const other = legacyReceipt(join(f.home, "apps", "acme", "omo"))
    writeFileSync(f.homeReceipt, other)

    // when
    reconcileInstallReceipts({ launcher: f.launcher, version: "5.1.92", asset: "omo-linux-x64", omoHome: f.omoHome })

    // then
    expect(readFileSync(f.homeReceipt, "utf8")).toBe(other)
    expect(existsSync(f.sidecar)).toBe(false)
  })

  test("#given a receipt of the running version written before the contract #when the launcher starts #then only the schema is stamped", () => {
    // given
    const f = fixture()
    writeFileSync(f.sidecar, legacyReceipt(f.launcher, { version: "5.1.92", channel: "pinned" }))

    // when
    reconcileInstallReceipts({ launcher: f.launcher, version: "5.1.92", asset: "omo-linux-x64", omoHome: f.omoHome })

    // then
    expect(read(f.sidecar)).toEqual({
      schema: 1,
      method: "standalone",
      channel: "pinned",
      version: "5.1.92",
      asset: "omo-linux-x64",
      binPath: f.launcher,
      profileEdits: [],
      installedAt: "2026-11-27T18:20:04Z",
    })
  })

  test("#given receipts that already state what runs #when the launcher starts #then nothing is written", () => {
    // given
    const current = legacyReceipt(OWNER.launcher, { schema: 1, version: "5.1.92" })
    const memory = memoryIo({ [OWNER.sidecar]: current, [OWNER.homeReceipt]: current })

    // when
    reconcileInstallReceipts({
      launcher: OWNER.launcher,
      version: "5.1.92",
      asset: "omo-linux-x64",
      omoHome: OWNER.omoHome,
      platform: "linux",
      io: memory.io,
    })

    // then
    expect(memory.writes).toEqual([])
  })

  test("#given a Windows receipt whose path differs from the running launcher only in case #when the launcher starts #then it is the same install and both receipts are rewritten", () => {
    // given
    const launcher = "C:\\Users\\Owner\\.local\\bin\\omo.exe"
    const sidecar = "C:\\Users\\Owner\\.local\\bin\\.omo-install.json"
    const homeReceipt = "C:\\Users\\Owner\\.omo\\install.json"
    const written = "c:\\users\\owner\\.LOCAL\\bin\\OMO.EXE"
    const stale = legacyReceipt(written, { asset: "omo-windows-x64.exe" })
    const memory = memoryIo({ [sidecar]: stale, [homeReceipt]: stale })

    // when
    reconcileInstallReceipts({
      launcher,
      version: "5.1.92",
      asset: "omo-windows-x64.exe",
      omoHome: "C:\\Users\\Owner\\.omo",
      platform: "win32",
      io: memory.io,
    })

    // then
    expect(memory.writes).toEqual([sidecar, homeReceipt])
    expect(JSON.parse(memory.files[sidecar] ?? "")).toMatchObject({ schema: 1, version: "5.1.92", binPath: written })
  })

  for (const [name, text] of [
    ["cut short", '{\n  "method": "standalone",\n  "binPath": '],
    ["a list", "[]\n"],
    ["without a launcher path", `${JSON.stringify({ method: "standalone", version: "5.1.84" })}\n`],
    ["of another install method", `${JSON.stringify({ method: "npm", version: "5.1.84", binPath: "/x/omo" })}\n`],
  ] as const) {
    test(`#given a receipt that is ${name} #when the launcher starts #then it is not this launcher's to rewrite and is left as it is`, () => {
      // given
      const f = fixture()
      writeFileSync(f.sidecar, text)
      const reported: string[] = []

      // when
      reconcileInstallReceipts({
        launcher: f.launcher,
        version: "5.1.92",
        asset: "omo-linux-x64",
        omoHome: f.omoHome,
        report: (line) => reported.push(line),
      })

      // then
      expect(readFileSync(f.sidecar, "utf8")).toBe(text)
      expect(reported).toEqual([])
    })
  }

  test("#given one receipt cannot be written #when the launcher starts #then the start goes on, the failure is said once with the file, and the other receipt is still rewritten", () => {
    // given
    const stale = legacyReceipt(OWNER.launcher)
    const memory = memoryIo({ [OWNER.sidecar]: stale, [OWNER.homeReceipt]: stale }, OWNER.sidecar)
    const reported: string[] = []

    // when
    reconcileInstallReceipts({
      launcher: OWNER.launcher,
      version: "5.1.92",
      asset: "omo-linux-x64",
      omoHome: OWNER.omoHome,
      platform: "linux",
      io: memory.io,
      report: (line) => reported.push(line),
    })

    // then
    expect(reported).toHaveLength(1)
    expect(reported[0]).toContain(OWNER.sidecar)
    expect(reported[0]).toContain("EACCES")
    expect(memory.writes).toEqual([OWNER.homeReceipt])
    expect(JSON.parse(memory.files[OWNER.homeReceipt] ?? "")).toMatchObject({ version: "5.1.92" })
  })

  // The shell installer is the other writer of this format: what it writes must be what the launcher reads.
  test.skipIf(process.platform === "win32")(
    "#given the receipts install.sh wrote for a launcher #when a newer binary starts there #then both are valid, name the launcher and state the newer version",
    () => {
      // given
      const f = fixture()
      const wrote = spawnSync(
        "bash",
        [
          "-c",
          `source "$1"; write_receipt latest 5.1.84 omo-linux-x64 "$2" ""`,
          "installer-test",
          installer,
          f.launcher,
        ],
        { encoding: "utf8", env: { HOME: f.home, PATH: process.env.PATH ?? "" } },
      )
      expect(wrote.stderr).toBe("")
      expect(wrote.status).toBe(0)
      expect(read(f.sidecar)).toMatchObject({ schema: 1, version: "5.1.84", binPath: f.launcher })

      // when
      reconcileInstallReceipts({ launcher: f.launcher, version: "5.1.92", asset: "omo-linux-x64", omoHome: f.omoHome })

      // then
      for (const receipt of [f.sidecar, f.homeReceipt]) {
        expect(read(receipt)).toMatchObject({
          schema: 1,
          method: "standalone",
          version: "5.1.92",
          binPath: f.launcher,
          installedAt: "2026-12-02T16:41:45Z",
        })
      }
    },
  )
})
