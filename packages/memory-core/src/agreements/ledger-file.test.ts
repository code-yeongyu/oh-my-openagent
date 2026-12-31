import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { GitMemoryRepo, type GitExec } from "../git"
import { readLedger } from "./ledger"
import { AGREEMENTS_PATH } from "./types"

async function pictureAt(repo: GitMemoryRepo, revision: string) {
  return (await readLedger(repo, revision)).picture
}

const FIRST = "1".repeat(40)
const SECOND = "2".repeat(40)

function fixture() {
  const dir = join(tmpdir(), `agreements-read-${crypto.randomUUID()}`)
  const commands: string[][] = []
  const contents = new Map<string, string>([
    [FIRST, "first ledger\n"],
    [SECOND, "second ledger\n"],
  ])
  const blobs = new Map<string, string>()
  let fail = false
  const exec: GitExec = {
    async run(argv) {
      commands.push([...argv])
      const revision = argv
        .map((arg) => /^(HEAD|[0-9a-f]{40}|[0-9a-f]{64})(?::|$)/.exec(arg)?.[1])
        .find((value) => value !== undefined)
      if (revision === undefined) throw new Error(`Unexpected git argv: ${JSON.stringify(argv)}`)
      if (fail) return { code: 128, stdout: "", stderr: "unavailable object" }
      if (argv[0] === "cat-file") return { code: 0, stdout: blobs.get(revision) ?? "", stderr: "" }
      const content = contents.get(revision)
      const oid = revision === "HEAD" ? (content === "before\n" ? FIRST : SECOND) : revision
      if (content) blobs.set(oid, content)
      return {
        code: 0,
        stdout: content === undefined ? "" : "100644 blob " + oid + "\t" + AGREEMENTS_PATH + "\0",
        stderr: "",
      }
    },
  }
  const open = (cwd = dir) => new GitMemoryRepo({ dir: cwd, agentId: "ledger-test", exec })
  return {
    dir,
    commands,
    contents,
    open,
    fail: (value: boolean) => {
      fail = value
    },
  }
}

describe("pictureAt immutable revision cache", () => {
  it("#given a SHA-256 revision #when read twice #then caches the ledger with exact git argv", async () => {
    // given
    const f = fixture()
    const revision = "a".repeat(64)
    f.contents.set(revision, "sha256 ledger\n")
    // when
    const values = [await pictureAt(f.open(), revision), await pictureAt(f.open(), revision)]
    // then
    expect(values).toEqual(["sha256 ledger\n", "sha256 ledger\n"])
    expect(f.commands).toEqual([
      ["ls-tree", "-r", "-z", revision],
      ["cat-file", "blob", revision],
      ["ls-tree", "-r", "-z", revision],
    ])
  })

  it("#given one SHA read by two repo instances #when read again #then the blob is not re-read", async () => {
    // given
    const f = fixture()
    expect(await pictureAt(f.open(), FIRST)).toBe("first ledger\n")
    const before = f.commands.length
    // when
    const again = await pictureAt(f.open(), FIRST)
    // then
    expect(again).toBe("first ledger\n")
    expect(f.commands.length).toBe(before + 1)
    expect(f.commands).toEqual([
      ["ls-tree", "-r", "-z", FIRST],
      ["cat-file", "blob", FIRST],
      ["ls-tree", "-r", "-z", FIRST],
    ])
  })

  it("#given cached content #when another SHA is read #then reads the new committed ledger", async () => {
    // given
    const f = fixture()
    await pictureAt(f.open(), FIRST)
    // when
    const next = await pictureAt(f.open(), SECOND)
    // then
    expect(next).toBe("second ledger\n")
    expect(f.commands.filter((argv) => argv[0] === "ls-tree")).toHaveLength(2)
  })

  it("#given an absent ledger #when the SHA is read twice #then undefined is cached", async () => {
    // given
    const f = fixture()
    f.contents.delete(FIRST)
    // when
    const values = [await pictureAt(f.open(), FIRST), await pictureAt(f.open(), FIRST)]
    // then
    expect(values).toEqual([undefined, undefined])
    expect(f.commands).toHaveLength(2)
  })

  it("#given two repositories #when the same SHA is read #then each repository is queried", async () => {
    // given
    const f = fixture()
    await pictureAt(f.open(), FIRST)
    // when
    await pictureAt(f.open(`${f.dir}-other`), FIRST)
    // then
    expect(f.commands.filter((argv) => argv[0] === "ls-tree")).toHaveLength(2)
  })

  it("#given a mutable HEAD revision #when its content changes #then it is read again", async () => {
    // given
    const f = fixture()
    f.contents.set("HEAD", "before\n")
    expect(await pictureAt(f.open(), "HEAD")).toBe("before\n")
    // when
    f.contents.set("HEAD", "after\n")
    const next = await pictureAt(f.open(), "HEAD")
    // then
    expect(next).toBe("after\n")
  })

  it("#given a failed immutable read #when retried #then the failure was not cached", async () => {
    // given
    const f = fixture()
    f.fail(true)
    let failure: unknown
    try {
      await pictureAt(f.open(), FIRST)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    // when
    f.fail(false)
    const content = await pictureAt(f.open(), FIRST)
    // then
    expect(content).toBe("first ledger\n")
  })

  it("#given simultaneous reads of one SHA #when completed #then both lookups share one blob read", async () => {
    // given
    const f = fixture()
    // when
    const values = await Promise.all([pictureAt(f.open(), FIRST), pictureAt(f.open(), FIRST)])
    // then
    expect(values).toEqual(["first ledger\n", "first ledger\n"])
    expect(f.commands).toHaveLength(3)
  })

  it("#given many later revisions #when an old SHA is revisited #then bounded cache eviction re-reads it", async () => {
    // given
    const f = fixture()
    await pictureAt(f.open(), FIRST)
    for (let index = 0; index < 40; index += 1) {
      const oid = index.toString(16).padStart(40, "0")
      f.contents.set(oid, String(index))
      await pictureAt(f.open(), oid)
    }
    const before = f.commands.length
    // when
    const value = await pictureAt(f.open(), FIRST)
    // then
    expect(value).toBe("first ledger\n")
    expect(f.commands.length - before).toBe(2)
  })
})
