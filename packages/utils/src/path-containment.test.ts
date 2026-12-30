import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import {
  containedRelativePath,
  isDarwinAutomountTriggerPath,
  isPathInside,
  resolveSegmentwise,
} from "./path-containment"

const shortHome = String.raw`C:\Users\RUNNER~1`
const longHome = String.raw`C:\Users\runneradmin`
const temp = String.raw`AppData\Local\Temp`

function realpath(path: string): string {
  if (win32.basename(path) === "missing.md") throw Object.assign(new Error("missing"), { code: "ENOENT" })
  return win32.normalize(path).replace(/\\RUNNER~1(?=\\|$)/i, "\\runneradmin")
}

describe("Windows path containment", () => {
  for (const [child, parent, expected] of [
    [win32.join(shortHome, temp, "note.md"), win32.join(longHome, temp), true],
    [win32.join(longHome, temp, "note.md"), win32.join(shortHome, temp), true],
    ["c:/USERS/RUNNER~1/AppData/Local/Temp\\note.md", win32.join(longHome, temp), true],
    [win32.join(shortHome, temp), win32.join(longHome, temp), true],
    [win32.join(shortHome, `${temp}-other`, "note.md"), win32.join(longHome, temp), false],
    [win32.join(shortHome, temp, "..", "private", "note.md"), win32.join(longHome, temp), false],
    [String.raw`D:\Users\runneradmin\AppData\Local\Temp\note.md`, win32.join(longHome, temp), false],
  ] as const) {
    test(`#given Windows paths #when comparing ${child} to ${parent} #then containment is ${expected}`, () => {
      const result = isPathInside(child, parent, { platform: "win32", realpath })

      expect(
        result,
        `canonical child=${win32.join(realpath(win32.dirname(child)), win32.basename(child))}; parent=${realpath(parent)}`,
      ).toBe(expected)
    })
  }
})

test("#given POSIX paths #when case differs #then they remain distinct", () => {
  const result = isPathInside("/memory/PROJECT/notes.md", "/memory/project", {
    platform: "linux",
    realpath: (path) => path,
  })

  expect(result).toBe(false)
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

// Windows creates directory junctions without privileges; a junction target must be absolute,
// and Windows applies `..` textually, so each case asserts the verdict the OS's own open agrees with.
function linkDir(target: string, path: string): void {
  if (process.platform === "win32") fs.symlinkSync(win32.resolve(win32.dirname(path), target), path, "junction")
  else fs.symlinkSync(target, path, "dir")
}

function symlinkFixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "path-containment-")))
  roots.push(root)
  const inside = join(root, "inside")
  const outside = join(root, "outside")
  fs.mkdirSync(join(inside, "workspace"), { recursive: true })
  fs.mkdirSync(join(outside, "subdir"), { recursive: true })
  fs.mkdirSync(join(outside, "workspace"), { recursive: true })
  fs.writeFileSync(join(inside, "workspace", "note.md"), "inside")
  fs.writeFileSync(join(outside, "workspace", "note.md"), "outside")
  linkDir(join(outside, "subdir"), join(inside, "jump"))
  linkDir("jump/..", join(inside, "entry"))
  return { inside, child: join(inside, "entry", "workspace") }
}

const opensInside = (path: string) => fs.readFileSync(`${path}/note.md`, "utf8") === "inside"

test("#given a link whose target contains dot-dot #when native containment runs #then the verdict matches the directory the OS opens", () => {
  const { inside, child } = symlinkFixture()

  const result = isPathInside(child, inside)

  expect(result).toBe(opensInside(child))
  if (process.platform !== "win32") expect(result).toBe(false)
})

test("#given a Node-style lexical realpath fake #when default containment runs #then it still uses the native lookup", () => {
  const { inside, child } = symlinkFixture()
  const native = fs.realpathSync.native
  const legacy = spyOn(fs, "realpathSync").mockImplementation((input) =>
    input === child ? join(inside, "workspace") : native(input),
  )
  Object.assign(legacy, { native })
  try {
    expect(fs.realpathSync(child)).toBe(join(inside, "workspace"))

    const result = isPathInside(child, inside)

    expect(result).toBe(opensInside(child))
  } finally {
    legacy.mockRestore()
  }
})

test("#given dot-dot after a link in the input #when containment runs #then it judges the path the OS opens", () => {
  const { inside } = symlinkFixture()
  const child = `${inside}/jump/../workspace`

  const result = isPathInside(child, inside)

  expect(result).toBe(opensInside(child))
  if (process.platform !== "win32") expect(result).toBe(false)
})

test("#given existing paths #when containment runs #then inside and different directories stay distinct", () => {
  const { inside } = symlinkFixture()

  expect(containedRelativePath(join(inside, "workspace", "note.md"), inside)).toBe(join("workspace", "note.md"))
  expect(containedRelativePath(join(inside, "..", "outside"), inside)).toBeUndefined()
  expect(containedRelativePath(inside, inside)).toBe("")
})

test("#given dot-dot after a link in the parent #when containment runs #then the parent is also resolved natively", () => {
  const { inside } = symlinkFixture()
  const parent = `${inside}/jump/..`

  expect(isPathInside(join(inside, "workspace"), parent)).toBe(process.platform === "win32")
})

test.if(process.platform === "darwin")(
  "#given a case alias of the same directory #when native containment runs #then it is accepted",
  () => {
    const { inside } = symlinkFixture()
    const alias = inside.replace(/inside$/, "INSIDE")
    // Case-sensitive macOS volumes have distinct directory names, not an alias.
    if (!fs.existsSync(alias)) {
      expect(() => containedRelativePath(alias, inside)).toThrow()
      return
    }

    expect(containedRelativePath(alias, inside)).toBe("")
  },
)

test("#given an absent target #when strict containment runs #then it throws instead of granting an ancestor", () => {
  const { inside } = symlinkFixture()

  expect(() => isPathInside(join(inside, "missing.md"), inside)).toThrow()
})

describe("isDarwinAutomountTriggerPath (#11545)", () => {
  const darwin = { platform: "darwin" as const, homeDir: "/Users/someone" }
  const cases: ReadonlyArray<
    readonly [string, typeof darwin | { platform: NodeJS.Platform; homeDir: string }, boolean]
  > = [
    ["/home", darwin, true],
    ["/home/", darwin, true],
    ["/home/other/work/run.sh", darwin, true],
    ["/net", darwin, true],
    ["/net/host/share", darwin, true],
    ["/Users/someone/../../home/x", darwin, true],
    ["/HOME/other", darwin, true],
    ["/Net/host/share", darwin, true],
    ["/System/Volumes/Data/home/other", darwin, true],
    ["/system/volumes/data/net/host", darwin, true],
    ["/System/Volumes/Data/homebrew", darwin, false],
    ["/System/Volumes/Data/Users/someone", darwin, false],
    ["/HOME/Someone/work", { platform: "darwin", homeDir: "/home/someone" }, false],
    ["/homebrew/bin", darwin, false],
    ["/network", darwin, false],
    ["/Users/someone/home", darwin, false],
    ["/opt/home", darwin, false],
    ["/var/home/x", darwin, false],
    ["/home/someone/work", { platform: "darwin", homeDir: "/home/someone" }, false],
    ["/home/someone", { platform: "darwin", homeDir: "/home/someone" }, false],
    ["/home/other", { platform: "darwin", homeDir: "/home/someone" }, true],
    ["/home", { platform: "darwin", homeDir: "/home/someone" }, true],
    ["/home/x", { platform: "darwin", homeDir: "/" }, true],
    ["/home/x", { platform: "linux", homeDir: "/home/someone" }, false],
    ["/net/host", { platform: "linux", homeDir: "/home/someone" }, false],
    ["/home/x", { platform: "win32", homeDir: "C:\\Users\\someone" }, false],
  ]
  test.each(cases)("%s %o -> %p", (path, options, expected) => {
    expect(isDarwinAutomountTriggerPath(path, options)).toBe(expected)
  })
})

describe("resolveSegmentwise resolves in the order open(2) does", () => {
  const directory = () => ({ isDirectory: () => true })

  test("a relative target is anchored at the working directory, not at the filesystem root", () => {
    const realpath = (path: string) => (path === "." ? "/base" : path)
    // Without the anchor the walk starts at "/" and names "/note.md", which is not the file the opener reaches.
    expect(resolveSegmentwise("note.md", { platform: "linux", realpath, lstat: directory })).toBe("/base/note.md")
  })

  describe("win32 missing remainders", () => {
    const root = "C:\\"
    const repo = "C:\\repo"
    const note = "C:\\repo\\note.md"
    const enoent = (path: string): never => {
      throw Object.assign(new Error(`missing: ${path}`), { code: "ENOENT" })
    }
    const exists = new Set([root, repo, note])
    const realpath = (path: string) => (exists.has(path) ? path : enoent(path))
    const lstat = (path: string) => (exists.has(path) ? { isDirectory: () => path !== note } : enoent(path))

    test.each(["a/./b", "a//b", "new/dir/", "a\\.\\b", "new\\dir\\", "missing/../new.md"])(
      "refuses a missing remainder spelled with a dot, dot-dot or empty segment: %s",
      (remainder) => {
        expect(() => resolveSegmentwise(`${repo}\\${remainder}`, { platform: "win32", realpath, lstat })).toThrow(
          /unresolvable remainder/,
        )
      },
    )

    test("accepts dot-dot that collapses onto an existing file, as the Windows opener does", () => {
      expect(resolveSegmentwise(`${repo}\\missing\\..\\note.md`, { platform: "win32", realpath, lstat })).toBe(note)
    })

    test("a dot-dot in the existing prefix does not invalidate a plain missing suffix", () => {
      expect(resolveSegmentwise(`${repo}/..\\repo/new/note.md`, { platform: "win32", realpath, lstat })).toBe(
        "C:\\repo\\new\\note.md",
      )
    })

    test("keeps a plain missing remainder", () => {
      expect(resolveSegmentwise(`${repo}/new/note.md`, { platform: "win32", realpath, lstat })).toBe(
        "C:\\repo\\new\\note.md",
      )
    })
  })

  test("win32 refuses a missing remainder only when the caller needs an existing path", () => {
    const root = "C:\\"
    const enoent = (path: string): never => {
      throw Object.assign(new Error(`missing: ${path}`), { code: "ENOENT" })
    }
    const realpath = (path: string) => (path === root ? path : enoent(path))
    const lstat = (path: string) => (path === root ? directory() : enoent(path))
    const target = `${root}nope\\note.md`
    expect(resolveSegmentwise(target, { platform: "win32", realpath, lstat })).toBe(win32.resolve(target))
    expect(() => resolveSegmentwise(target, { platform: "win32", realpath, lstat, allowMissing: false })).toThrow(
      /unresolvable remainder/,
    )
  })

  test.each(["\\", "/"])("win32 throws ENOTDIR when a resolved file path ends in %s", (separator) => {
    const root = "C:\\"
    const realpath = (path: string) => win32.normalize(path)
    const lstat = (path: string) => ({ isDirectory: () => path === root })
    const target = `${root}note.md${separator}`
    expect(pathErrorCode(() => resolveSegmentwise(target, { platform: "win32", realpath, lstat }))).toBe("ENOTDIR")
  })

  test.each([
    { platform: "linux", root: "/", target: "/denied" },
    { platform: "win32", root: "C:\\", target: "C:\\denied" },
  ] as const)(
    "propagates an lstat failure instead of treating it as a missing $platform entry",
    ({ platform, root, target }) => {
      const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
      const denied = Object.assign(new Error("denied"), { code: "EACCES" })
      const realpath = (path: string) => {
        if (path === root) return root
        throw missing
      }
      const lstat = (path: string) => {
        if (path === root) return directory()
        throw denied
      }

      let caught: unknown
      try {
        resolveSegmentwise(target, { platform, realpath, lstat })
      } catch (error) {
        caught = error
      }
      expect(caught).toBe(denied)
    },
  )
})

const pathErrorCode = (operation: () => unknown): unknown => {
  try {
    operation()
  } catch (error) {
    if (error instanceof Error && "code" in error) return error.code
  }
  return undefined
}

test("#given an empty path #when segment-wise resolution runs #then it throws ENOENT", () => {
  expect(pathErrorCode(() => resolveSegmentwise(""))).toBe("ENOENT")
})

test.if(process.platform !== "win32").each(["/", "/.", "/.."])(
  "#given a regular file #when its POSIX path ends with %s #then resolution throws ENOTDIR",
  (suffix) => {
    const { inside } = symlinkFixture()
    const file = join(inside, "workspace", "note.md")

    expect(pathErrorCode(() => resolveSegmentwise(`${file}${suffix}`))).toBe("ENOTDIR")
  },
)

test.if(process.platform !== "win32")(
  "#given a directory #when its POSIX path ends in slash #then resolution succeeds",
  () => {
    const { inside } = symlinkFixture()
    const directory = join(inside, "workspace")

    expect(resolveSegmentwise(`${directory}/`)).toBe(fs.realpathSync.native(directory))
  },
)

test("#given an injected resolver for complete paths #when containment compares child and parent #then both inputs are resolved whole", () => {
  const child = "/virtual/repo/note.md"
  const parent = "/virtual/repo"
  const canonicalPaths = new Map([
    [child, "/canonical/repo/note.md"],
    [parent, "/canonical/repo"],
  ])
  const calls: string[] = []
  const realpath = (input: string): string => {
    calls.push(input)
    const canonical = canonicalPaths.get(input)
    if (canonical === undefined)
      throw Object.assign(new Error(`unexpected resolver input: ${input}`), { code: "EINVAL" })
    return canonical
  }

  const relative = containedRelativePath(child, parent, { platform: "linux", realpath })

  expect(relative).toBe("note.md")
  expect(calls).toEqual([child, parent])
})
