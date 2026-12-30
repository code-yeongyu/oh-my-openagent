import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { EmbeddedFile } from "./compile-runtime"
import { SIDECAR_RECEIPT_NAME } from "./install-receipt"
import { provisionLauncher } from "./launcher-provision"

const SHELL = "native/shell/win32-x64"
const FILES = { "package.json": "{}\n", [`${SHELL}/bash.exe`]: "b".repeat(8_000) }
const LAUNCHER = "x".repeat(6_000)
// Room for the main payload, the executable and the receipt, or for the shell, but not for all of them.
const TIGHT_DISK = 10_000

const manifest = {
  omoAiVersion: "1.0.0",
  enginePin: "1.0.0",
  manifestSha: "build-a",
  entries: Object.entries(FILES).map(([relPath, text]) => ({
    relPath,
    sha256: createHash("sha256").update(text).digest("hex"),
    size: text.length,
    mode: 0o644,
  })),
}
const embedded = Object.entries(FILES).map(([name, text]): EmbeddedFile => Object.assign(new Blob([text]), { name }))

/** Refuses what does not fit in `capacity` bytes under `directory`, and lists every file the start tried to write. */
function limitDisk(directory: string, capacity: number) {
  const { writeFileSync: write, copyFileSync: copy } = fs
  const attempted: string[] = []
  const reserve = (path: string, size: number) => {
    attempted.push(basename(path).replace(/\.tmp-.*/, ""))
    const used = fs
      .readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((name) => fs.statSync(join(directory, name)))
      .reduce((total, stats) => total + (stats.isFile() ? stats.size : 0), 0)
    if (used + size > capacity) throw Object.assign(new Error(`ENOSPC: ${path}`), { code: "ENOSPC" })
  }
  const writes = spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
    reserve(String(path), Buffer.byteLength(data))
    write(path, data, options)
  })
  const copies = spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
    reserve(String(to), fs.statSync(from).size)
    copy(from, to, mode)
  })
  return {
    attempted,
    restore: () => {
      writes.mockRestore()
      copies.mockRestore()
    },
  }
}

test("a disk with no room for the bundled shell still starts omo, and the shell follows once there is room", async () => {
  // given
  const omoHome = fs.mkdtempSync(join(tmpdir(), "omo-launcher-provision-"))
  const runtimeDir = join(omoHome, "runtime")
  const launcher = join(omoHome, "launcher")
  const runtime = join(runtimeDir, "omo")
  const shellMarker = join(runtimeDir, SHELL, ".provisioned")
  fs.writeFileSync(launcher, LAUNCHER)
  fs.writeFileSync(
    join(omoHome, SIDECAR_RECEIPT_NAME),
    JSON.stringify({ method: "standalone", version: "0.9.0", binPath: launcher }),
  )
  const start = () => provisionLauncher({ manifest, embedded, launcher, runtime, omoHome })
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
  const disk = limitDisk(runtimeDir, TIGHT_DISK)

  try {
    // when, then: the first start and the next one
    const executable = process.platform === "win32" ? ["omo", "omo.verified"] : ["omo"]
    const first = ["package.json", ".provisioned", ...executable, SIDECAR_RECEIPT_NAME, "bash.exe"]
    for (const written of [first, ["bash.exe"]]) {
      await start()

      expect(disk.attempted.splice(0)).toEqual(written)
      expect(fs.readFileSync(runtime, "utf8")).toBe(LAUNCHER)
      expect(fs.existsSync(shellMarker)).toBe(false)
      expect(stderr).toHaveBeenLastCalledWith(expect.stringMatching(/bundled_shell_provision_failed .*: ENOSPC\n$/))
    }

    // when: the user has freed space
    disk.restore()
    await start()

    // then
    expect(fs.readFileSync(join(runtimeDir, SHELL, "bash.exe"), "utf8")).toBe(FILES[`${SHELL}/bash.exe`])
    expect(fs.readFileSync(shellMarker, "utf8")).toBe("build-a\n")
  } finally {
    disk.restore()
    stderr.mockRestore()
    fs.rmSync(omoHome, { recursive: true, force: true })
  }
})
