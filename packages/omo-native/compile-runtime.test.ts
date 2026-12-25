import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  provisionBundledShell,
  provisionEmbeddedRuntime,
  type EmbeddedFile,
  type EmbeddedManifest,
} from "./compile-runtime"

const SHELL = "native/shell/win32-x64"
const BASH = "MZ bundled bash ".repeat(512)
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

type Payload = { readonly manifest: EmbeddedManifest; readonly embedded: EmbeddedFile[] }

function payload(options: { manifestSha?: string; bash?: string; tamper?: (stored: Uint8Array) => Uint8Array } = {}) {
  const bash = options.bash ?? BASH
  const zst = Bun.zstdCompressSync(bash)
  const raw = {
    "package.json": "{}\n",
    [`${SHELL}/sh.exe`]: `MZ sh ${options.manifestSha}`,
    [`${SHELL}/tools/timeout.exe`]: "MZ timeout",
  }
  const entries: EmbeddedManifest["entries"] = [
    {
      relPath: `${SHELL}/bash.exe`,
      sha256: sha256(bash),
      size: bash.length,
      mode: 0o755,
      stored: { relPath: `${SHELL}/bash.exe.zst`, sha256: sha256(zst), size: zst.byteLength, encoding: "zstd" },
    },
    ...Object.entries(raw).map(([relPath, text]) => ({
      relPath,
      sha256: sha256(text),
      size: text.length,
      mode: relPath.endsWith(".exe") ? 0o755 : 0o644,
    })),
  ]
  const asset = (relPath: string, bytes: string | Uint8Array<ArrayBuffer>): EmbeddedFile =>
    Object.assign(new Blob([bytes]), { name: `omo-runtime/${relPath}` })
  const result: Payload = {
    manifest: { omoAiVersion: "1.0.0", enginePin: "1.0.0", manifestSha: options.manifestSha ?? "build-a", entries },
    embedded: [
      asset(`${SHELL}/bash.exe.zst`, new Uint8Array(options.tamper?.(zst) ?? zst)),
      ...Object.entries(raw).map(([relPath, text]) => asset(relPath, text)),
    ],
  }
  return result
}

const eperm = (path: string) => Object.assign(new Error(`EPERM: ${path}`), { code: "EPERM" })
const isBash = (path: string) => path.includes("bash.exe")

const realWrites = { writeFileSync, renameSync }
const failingWrite: typeof realWrites = {
  writeFileSync: (path, data, options) => {
    if (isBash(String(path))) {
      // A full disk leaves the bytes written so far.
      writeFileSync(path, "MZ part", options)
      throw eperm(String(path))
    }
    writeFileSync(path, data, options)
  },
  renameSync,
}
const failingRename: typeof realWrites = {
  writeFileSync,
  renameSync: (from, to) => {
    if (isBash(String(to))) throw eperm(String(to))
    renameSync(from, to)
  },
}

let runtime = ""
let stderr: Mock<typeof process.stderr.write>
beforeEach(() => {
  runtime = join(mkdtempSync(join(tmpdir(), "omo-bundled-shell-")), "runtime")
  stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
})
afterEach(() => {
  stderr.mockRestore()
  rmSync(dirname(runtime), { recursive: true, force: true })
})

const at = (relPath: string) => join(runtime, relPath)
const markerOf = (relPath: string) => (existsSync(at(relPath)) ? readFileSync(at(relPath), "utf8").trim() : undefined)
const mainMarker = () => markerOf(".provisioned")
const shellMarker = () => markerOf(`${SHELL}/.provisioned`)
const temporaries = () => readdirSync(runtime, { recursive: true }).filter((path) => String(path).includes(".tmp-"))
const provision = async (built: Payload, writes?: typeof realWrites) => {
  await provisionEmbeddedRuntime(built.manifest, built.embedded, runtime, writes)
  await provisionBundledShell(built.manifest, built.embedded, runtime, writes)
}

describe("bundled shell provisioning", () => {
  test("a compressed bash.exe is installed with the bytes its entry names", async () => {
    await provision(payload())

    expect(sha256(readFileSync(at(`${SHELL}/bash.exe`)))).toBe(sha256(BASH))
    expect(readFileSync(at(`${SHELL}/tools/timeout.exe`), "utf8")).toBe("MZ timeout")
    expect(existsSync(at(`${SHELL}/bash.exe.zst`))).toBe(false)
    if (process.platform !== "win32") expect(statSync(at(`${SHELL}/bash.exe`)).mode & 0o777).toBe(0o755)
    expect([mainMarker(), shellMarker()]).toEqual(["build-a", "build-a"])
    expect(temporaries()).toEqual([])
  })

  for (const [fault, writes] of [
    ["write", failingWrite],
    ["rename", failingRename],
  ] as const) {
    test(`a refused ${fault} of bash.exe still starts, leaves nothing partial and completes on the next start`, async () => {
      await provision(payload(), writes)

      expect([mainMarker(), shellMarker()]).toEqual(["build-a", undefined])
      expect(existsSync(at(`${SHELL}/bash.exe`))).toBe(false)
      expect(existsSync(at(`${SHELL}/sh.exe`))).toBe(false)
      expect(temporaries()).toEqual([])
      expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringMatching(/bundled_shell_provision_failed .*bash\.exe: EPERM\n$/),
      ])

      await provision(payload())
      expect(sha256(readFileSync(at(`${SHELL}/bash.exe`)))).toBe(sha256(BASH))
      expect(shellMarker()).toBe("build-a")
    })
  }

  test("a rename refused because another process already placed the same bash.exe counts as done", async () => {
    mkdirSync(at(SHELL), { recursive: true })
    writeFileSync(at(`${SHELL}/bash.exe`), BASH)

    await provision(payload(), failingRename)

    expect(shellMarker()).toBe("build-a")
    expect(temporaries()).toEqual([])
    expect(stderr).not.toHaveBeenCalled()
  })

  test("a damaged bash.exe that cannot be replaced is not taken for the shell", async () => {
    mkdirSync(at(SHELL), { recursive: true })
    // Same size as the entry, so only the digest tells them apart.
    writeFileSync(at(`${SHELL}/bash.exe`), "x".repeat(BASH.length))

    await provision(payload(), failingRename)

    expect([mainMarker(), shellMarker()]).toEqual(["build-a", undefined])
  })

  test("altered stored bytes are refused before anything is installed", async () => {
    const tampered = payload({ tamper: (stored) => stored.with(stored.length - 1, (stored.at(-1) ?? 0) ^ 1) })

    await expect(provision(tampered)).rejects.toThrow(`embedded asset integrity mismatch: ${SHELL}/bash.exe.zst`)

    expect(existsSync(at(`${SHELL}/bash.exe`))).toBe(false)
    expect(shellMarker()).toBeUndefined()
  })

  test("stored bytes that unpack to something else are refused", async () => {
    const built = payload()
    const entries = built.manifest.entries.map((entry) =>
      entry.stored === undefined ? entry : { ...entry, sha256: sha256("another bash") },
    )

    await expect(provision({ ...built, manifest: { ...built.manifest, entries } })).rejects.toThrow(
      `embedded asset integrity mismatch: ${SHELL}/bash.exe`,
    )

    expect(existsSync(at(`${SHELL}/bash.exe`))).toBe(false)
  })

  test("two starts sharing one empty directory both finish with one good bash.exe", async () => {
    const written: string[] = []
    const recorded: typeof realWrites = {
      writeFileSync: (path, data, options) => {
        if (isBash(String(path))) written.push(String(path))
        writeFileSync(path, data, options)
      },
      renameSync,
    }

    await Promise.all([provision(payload(), recorded), provision(payload(), recorded)])

    expect(written).toHaveLength(2)
    expect(new Set(written).size).toBe(2)
    expect(sha256(readFileSync(at(`${SHELL}/bash.exe`)))).toBe(sha256(BASH))
    expect(readdirSync(at(SHELL)).sort()).toEqual([".provisioned", "bash.exe", "sh.exe", "tools"])
    expect([mainMarker(), shellMarker()]).toEqual(["build-a", "build-a"])
  })

  test("another build's shell marker is withdrawn before its files are replaced", async () => {
    await provision(payload())
    const next = payload({ manifestSha: "build-b", bash: "MZ newer bash" })

    // bash.exe is replaced, then the pass stops at sh.exe.
    await provision(next, {
      writeFileSync,
      renameSync: (from, to) => {
        if (!isBash(String(to))) throw eperm(String(to))
        renameSync(from, to)
      },
    })
    expect(readFileSync(at(`${SHELL}/bash.exe`), "utf8")).toBe("MZ newer bash")
    expect(shellMarker()).toBeUndefined()

    await provision(payload())
    expect(readFileSync(at(`${SHELL}/bash.exe`), "utf8")).toBe(BASH)
  })

  test("a refused shell marker still starts and is written on the next start", async () => {
    await provision(payload(), {
      renameSync,
      writeFileSync: (path, data, options) => {
        if (path === at(`${SHELL}/.provisioned`)) throw eperm(String(path))
        writeFileSync(path, data, options)
      },
    })

    expect([mainMarker(), shellMarker()]).toEqual(["build-a", undefined])

    await provision(payload())
    expect(shellMarker()).toBe("build-a")
  })

  for (const name of ["bash.exe", "sh.exe", "tools/timeout.exe"]) {
    for (const [damage, apply] of [
      ["removed", (path: string) => rmSync(path)],
      ["cut short", (path: string) => writeFileSync(path, "MZ")],
    ] as const) {
      test(`a ${name} ${damage} after provisioning is put back once per build`, async () => {
        const path = at(`${SHELL}/${name}`)
        await provision(payload())
        const intact = readFileSync(path)

        apply(path)
        await provision(payload())
        expect(readFileSync(path)).toEqual(intact)
        expect(shellMarker()).toBe("build-a")
        expect(stderr).not.toHaveBeenCalled()

        // Antivirus software would take every new copy too.
        rmSync(path)
        await provision(payload())
        expect(existsSync(path)).toBe(false)
        expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
          `omo: bundled_shell_removed_again ${path}: allow it in your antivirus software, delete ${at(SHELL)} and start omo again\n`,
        ])

        // The folder holds both markers, so deleting it asks for a fresh copy.
        rmSync(at(SHELL), { recursive: true })
        await provision(payload())
        expect(readFileSync(path)).toEqual(intact)
      })
    }
  }

  test("another build has its own repair", async () => {
    const next = payload({ manifestSha: "build-b", bash: "MZ newer bash" })
    for (const [built, bytes] of [
      [payload(), BASH],
      [next, "MZ newer bash"],
    ] as const) {
      await provision(built)
      rmSync(at(`${SHELL}/bash.exe`))
      await provision(built)
      expect(readFileSync(at(`${SHELL}/bash.exe`), "utf8")).toBe(bytes)
    }
  })

  test("a repair that cannot be recorded puts nothing back", async () => {
    await provision(payload())
    rmSync(at(`${SHELL}/bash.exe`))

    await provision(payload(), {
      renameSync,
      writeFileSync: (path, data, options) => {
        if (path === at(`${SHELL}/.restored`)) throw eperm(String(path))
        writeFileSync(path, data, options)
      },
    })

    expect(existsSync(at(`${SHELL}/bash.exe`))).toBe(false)
    expect(shellMarker()).toBeUndefined()
  })

  test("a repair that the disk refuses is retried on the next start", async () => {
    await provision(payload())
    rmSync(at(`${SHELL}/bash.exe`))

    await provision(payload(), failingWrite)
    expect(shellMarker()).toBeUndefined()

    await provision(payload())
    expect(sha256(readFileSync(at(`${SHELL}/bash.exe`)))).toBe(sha256(BASH))
  })

  test("an intact second start writes nothing and reads no payload", async () => {
    await provision(payload())
    // Same size, other bytes: a start that looked into the installed file would replace it.
    const altered = "x".repeat(BASH.length)
    writeFileSync(at(`${SHELL}/bash.exe`), altered)
    const { manifest, embedded } = payload()
    const read: string[] = []
    const watched = embedded.map((file) => {
      const bytes = () => {
        read.push(file.name)
        return new Blob([file]).bytes()
      }
      return Object.assign(file, { bytes, arrayBuffer: async () => (await bytes()).buffer })
    })
    const written: string[] = []

    await provision(
      { manifest, embedded: watched },
      {
        writeFileSync: (path) => void written.push(String(path)),
        renameSync: (_from, to) => void written.push(String(to)),
      },
    )

    expect({ read, written }).toEqual({ read: [], written: [] })
    expect(readFileSync(at(`${SHELL}/bash.exe`), "utf8")).toBe(altered)
  })

  test("a pass removes the temporary files of ended processes and keeps those of live ones", async () => {
    // No system hands out a pid this high.
    const [ended, live] = [2 ** 31 - 2, process.pid].map((pid) => `.tmp-${pid}-${randomUUID()}`)
    mkdirSync(at(`${SHELL}/tools`), { recursive: true })
    for (const name of [`bash.exe${ended}`, `tools/timeout.exe${ended}`, `bash.exe${live}`]) {
      writeFileSync(at(`${SHELL}/${name}`), "MZ part")
    }

    await provision(payload())

    expect(temporaries()).toEqual([join(SHELL, `bash.exe${live}`)])
    expect(shellMarker()).toBe("build-a")
  })

  test("a refused write of the main payload still fails the start", async () => {
    const refuseMain: typeof realWrites = {
      renameSync,
      writeFileSync: (path) => {
        throw eperm(String(path))
      },
    }

    await expect(provision(payload(), refuseMain)).rejects.toThrow("EPERM")

    expect(mainMarker()).toBeUndefined()
  })
})
