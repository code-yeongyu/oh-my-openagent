import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { entryKind, NODE_CONFIG_FILES } from "./files"

// #15784: config.edit refuses to write through a link in the scope's path. A Windows junction is not a symbolic link to
// lstat, so the kind must also come from where the directory really is.
const directory = { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }

describe("config file entry kinds", () => {
  test("#given a directory lstat calls plain whose real path is elsewhere (a junction) #then it is a link", () => {
    const real = (path: string) => (path === "/p/.omo" ? "/elsewhere" : path)
    expect(entryKind(directory, "/p/.omo", real, "linux")).toBe("symlink")
  })

  test("#given a directory that is where its parent says #then it is a directory, letter case aside on win32", () => {
    expect(entryKind(directory, "/p/.omo", (path) => path, "linux")).toBe("directory")
    const real = (path: string) => (path === "C:\\p\\.OMO" ? "C:\\p\\.omo" : path)
    expect(entryKind(directory, "C:\\p\\.OMO", real, "win32")).toBe("directory")
  })

  test("#given a real symbolic link to a directory and a real directory #when the production port reads them #then the link is a link", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "config-entry-kind-")))
    try {
      mkdirSync(join(root, "elsewhere"))
      mkdirSync(join(root, "plain"))
      symlinkSync(join(root, "elsewhere"), join(root, "linked"), "junction")
      expect(NODE_CONFIG_FILES.entry(join(root, "linked"))?.kind).toBe("symlink")
      expect(NODE_CONFIG_FILES.entry(join(root, "plain"))?.kind).toBe("directory")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
