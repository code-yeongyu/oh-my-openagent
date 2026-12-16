import { describe, expect, test } from "bun:test"

import { NODE_PROMPT_APPEND_FILE_SYSTEM, type PromptAppendFileSystem, readAuthorizedFile } from "./prompt-append-read"

// omo#9560 N2: the read is authorized on the object that was opened, not on a name checked before the open. A double
// stands in for the filesystem so a replacement between authorization and the open is deterministic.

const INSIDE = "/project/append.md"
const OUTSIDE = "/elsewhere/secret.md"
const authorized = (path: string): boolean => path.startsWith("/project/")
const file = (ino: number) => ({ isFile: () => true, size: 6, ino, dev: 1 })

function double(overrides: Partial<PromptAppendFileSystem>): PromptAppendFileSystem {
  return {
    realpath: (path) => path,
    open: () => 3,
    fstat: () => file(1),
    stat: () => file(1),
    openedPath: () => undefined,
    read: () => "append",
    close: () => {},
    ...overrides,
  }
}

describe("readAuthorizedFile", () => {
  test("#given the opened object lies outside the roots although its name was authorized #when read #then it is refused", () => {
    // given: a directory on the path was swapped for a link after authorization and swapped back after the open
    const fileSystem = double({ openedPath: () => OUTSIDE })

    // when
    const resolved = readAuthorizedFile(INSIDE, INSIDE, authorized, fileSystem)

    // then
    expect(resolved).toEqual({ ok: false, reason: "path_rejected", targetPath: INSIDE })
  })

  test("#given a platform that cannot name the opened object and a path that now resolves outside #when read #then it is refused", () => {
    // given
    const fileSystem = double({ realpath: () => OUTSIDE })

    // when
    const resolved = readAuthorizedFile(INSIDE, INSIDE, authorized, fileSystem)

    // then
    expect(resolved).toEqual({ ok: false, reason: "path_rejected", targetPath: INSIDE })
  })

  test("#given a platform that cannot name the opened object and a different file at the authorized name #when read #then it is refused", () => {
    // given
    const fileSystem = double({ stat: () => file(2) })

    // when
    const resolved = readAuthorizedFile(INSIDE, INSIDE, authorized, fileSystem)

    // then
    expect(resolved).toEqual({ ok: false, reason: "path_rejected", targetPath: INSIDE })
  })

  test("#given the opened object is the authorized file #when read #then its content is returned", () => {
    expect(readAuthorizedFile(INSIDE, INSIDE, authorized, double({ openedPath: () => INSIDE }))).toEqual({
      ok: true,
      value: "append",
    })
  })

  test.skipIf(process.platform !== "linux")(
    "#given Linux #when a descriptor is opened #then the platform names the opened object",
    () => {
      const descriptor = NODE_PROMPT_APPEND_FILE_SYSTEM.open(import.meta.path)
      try {
        expect(NODE_PROMPT_APPEND_FILE_SYSTEM.openedPath(descriptor)).toBe(import.meta.path)
      } finally {
        NODE_PROMPT_APPEND_FILE_SYSTEM.close(descriptor)
      }
    },
  )
})
