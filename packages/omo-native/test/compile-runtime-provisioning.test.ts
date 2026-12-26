import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { materializeProvisionedExecutable } from "../provisioned-executable"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

test("concurrent provisioners sharing a PID cannot consume each other's temporary executable", () => {
  // given: workers (or separate PID namespaces) can share a PID and destination.
  const root = fs.mkdtempSync(join(tmpdir(), "omo-provision-race-"))
  roots.push(root)
  const source = join(root, "source")
  const destination = join(root, "omo")
  fs.writeFileSync(source, "complete executable\n")
  const copyFile = fs.copyFileSync
  let competing = false
  const copy = spyOn(fs, "copyFileSync").mockImplementation((from, to, flags) => {
    copyFile(from, to, flags)
    if (!competing) {
      competing = true
      materializeProvisionedExecutable(source, destination, "linux")
    }
  })

  // when: the second provisioner publishes after the first copies, before chmod.
  try {
    expect(() => materializeProvisionedExecutable(source, destination, "linux")).not.toThrow()
  } finally {
    copy.mockRestore()
  }

  // then: both complete, and the published executable is ready to execute.
  expect(competing).toBe(true)
  expect(fs.readFileSync(destination, "utf8")).toBe("complete executable\n")
  if (process.platform !== "win32") expect(fs.statSync(destination).mode & 0o777).toBe(0o755)
  expect(fs.readdirSync(root).sort()).toEqual(["omo", "source"])
})

describe("the Windows copy of the executable", () => {
  const COMPLETE = "MZ complete executable"
  const HELD = Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
  // No system hands out a pid this high.
  const ENDED_PID = 2 ** 31 - 2

  function runtime(existing?: string) {
    const root = fs.mkdtempSync(join(tmpdir(), "omo-provision-windows-"))
    roots.push(root)
    const source = join(root, "launcher.exe")
    const directory = join(root, "runtime")
    const destination = join(directory, "omo.exe")
    fs.mkdirSync(directory)
    fs.writeFileSync(source, COMPLETE)
    if (existing !== undefined) fs.writeFileSync(destination, existing)
    const start = () => materializeProvisionedExecutable(source, destination, "win32")
    return { source, directory, destination, start }
  }
  const executables = (directory: string) => fs.readdirSync(directory).filter((name) => !name.endsWith(".verified"))

  /** Refuses renames onto `path` the way Windows does for a held file, until `release` says otherwise. */
  function hold(path: string, release: (refused: number) => boolean) {
    const rename = fs.renameSync
    let refused = 0
    return spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path && !release(refused)) {
        refused += 1
        throw HELD
      }
      rename(from, to)
    })
  }

  // CopyFile extends the destination first, so a copy that was killed can have the full size.
  for (const [damage, partial] of [
    ["a shorter", COMPLETE.slice(0, 5)],
    ["a full-size", COMPLETE.slice(0, 5).padEnd(COMPLETE.length, "\0")],
  ] as const) {
    test(`replaces ${damage} file that a killed start left behind`, () => {
      const { directory, destination, start } = runtime(partial)

      start()

      expect(fs.readFileSync(destination, "utf8")).toBe(COMPLETE)
      expect(executables(directory)).toEqual(["omo.exe"])
    })
  }

  test("a second start during the copy never meets a partial file and does not fail", () => {
    const { directory, destination, start } = runtime()
    const copyFile = fs.copyFileSync
    let second: string | undefined
    const copy = spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
      fs.writeFileSync(to, COMPLETE.slice(0, 5), { flag: "wx" })
      if (second === undefined) {
        second = "started"
        start()
        second = fs.readFileSync(destination, "utf8")
      }
      fs.rmSync(to)
      copyFile(from, to, mode)
    })

    try {
      start()
    } finally {
      copy.mockRestore()
    }

    expect(second).toBe(COMPLETE)
    expect(fs.readFileSync(destination, "utf8")).toBe(COMPLETE)
    expect(executables(directory)).toEqual(["omo.exe"])
  })

  test("a complete copy that another start already runs is left alone", () => {
    const { directory, destination, start } = runtime()
    const copyFile = fs.copyFileSync
    const copy = spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
      copyFile(from, to, mode)
      // The other start wins the race and hands off, so Windows now holds the destination.
      copyFile(from, destination)
    })
    const rename = hold(destination, () => false)

    try {
      expect(start).not.toThrow()
    } finally {
      copy.mockRestore()
      rename.mockRestore()
    }

    expect(executables(directory)).toEqual(["omo.exe"])
  })

  test("a wrong file that is in use is moved aside and removed by a later start", () => {
    const { directory, destination, start } = runtime("MZ another build")
    const rename = hold(destination, () => !fs.existsSync(destination))

    try {
      start()
    } finally {
      rename.mockRestore()
    }

    expect(fs.readFileSync(destination, "utf8")).toBe(COMPLETE)
    const [aside, ...others] = executables(directory).filter((name) => name !== "omo.exe")
    expect(others).toEqual([])
    expect(fs.readFileSync(join(directory, String(aside)), "utf8")).toBe("MZ another build")

    // The start that moved it, and the process that ran it, have ended.
    fs.renameSync(join(directory, String(aside)), join(directory, `omo.exe.tmp-${ENDED_PID}-${randomUUID()}`))
    start()
    expect(executables(directory)).toEqual(["omo.exe"])
  })

  test("a rename that is refused for a moment succeeds once the file is released", () => {
    const { destination, start } = runtime()
    const wait = spyOn(Atomics, "wait").mockImplementation(() => "timed-out")
    const rename = hold(destination, (refused) => refused === 2)

    try {
      start()
      expect(wait).toHaveBeenCalledTimes(1)
    } finally {
      rename.mockRestore()
      wait.mockRestore()
    }

    expect(fs.readFileSync(destination, "utf8")).toBe(COMPLETE)
  })

  test("a rename that is always refused fails the start and leaves nothing to run", () => {
    const { directory, destination, start } = runtime()
    const wait = spyOn(Atomics, "wait").mockImplementation(() => "timed-out")
    const rename = hold(destination, () => false)

    try {
      expect(start).toThrow("EPERM")
    } finally {
      rename.mockRestore()
      wait.mockRestore()
    }

    expect(fs.readdirSync(directory)).toEqual([])
  })

  test("a verified copy is not read or written again", () => {
    const { source, destination, start } = runtime()
    start()
    const opened = spyOn(fs, "openSync")
    const copied = spyOn(fs, "copyFileSync")

    try {
      start()
      expect([opened.mock.calls, copied.mock.calls]).toEqual([[], []])

      // A changed file is looked into again, whatever its size.
      fs.writeFileSync(destination, "x".repeat(COMPLETE.length))
      fs.utimesSync(destination, 1, 1)
      start()
    } finally {
      opened.mockRestore()
      copied.mockRestore()
    }

    expect(fs.readFileSync(destination)).toEqual(fs.readFileSync(source))
  })
})
